import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentEvent,
  agentEventToNewEvent,
  type InboxItem,
  type Session,
  type Usage,
  type UsageBudget,
} from "@agent-rishi/contracts";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { rowToInbox } from "../src/db/rows";
import { inboxItems } from "../src/db/schema";
import { usageLedger } from "../src/db/schema-usage";
import { EventStore } from "../src/events/store";
import { InboxService } from "../src/services/inbox-service";
import type { PricedRow } from "../src/services/usage/aggregate";
import {
  budgetHolds,
  budgetMatches,
  budgetScopeChanged,
  evaluateBudget,
} from "../src/services/usage/budgets";
import { UsageService } from "../src/services/usage/usage-service";
import { sampleSession } from "./helpers";
import { removeTree } from "./support/remove-tree";

/** Budgets that stop work (§8, F10b1a): the evaluator, the gate, settings and stop episodes. */

const NOW = Date.parse("2026-11-07T15:00:00.000Z");
const TODAY = "2026-11-07";

const budget = (extra: Partial<UsageBudget> = {}): UsageBudget => ({
  id: "b1",
  projectId: null,
  period: "monthly",
  limitUsd: 10,
  warnAtPercent: 80,
  enabled: true,
  role: null,
  connection: null,
  perRun: false,
  stop: true,
  ...extra,
});

const row = (extra: Partial<PricedRow> = {}): PricedRow => ({
  sessionId: "s1",
  turnId: "t1",
  projectId: "p1",
  provider: "claude",
  connectionId: null,
  model: "claude-sonnet-5-5",
  role: "agent",
  source: "user",
  automationId: null,
  inputTokens: 1,
  outputTokens: 1,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  reportedCostUsd: 6,
  costUsd: 6,
  costSource: "reported",
  ts: `${TODAY}T10:00:00.000Z`,
  day: TODAY,
  ...extra,
});

const names = { project: () => "Shop", connection: (k: string) => k };

/** The only (first) element; fails the test when there is none. */
function one<T>(xs: readonly T[]): T {
  const x = xs[0];
  if (x === undefined) throw new Error("expected an element");
  return x;
}
const clock = (extra: Partial<Parameters<typeof evaluateBudget>[2]> = {}) => ({
  today: TODAY,
  timezone: "UTC",
  allowances: [],
  enforced: true,
  ...extra,
});
const target = {
  projectId: "p1",
  role: "agent" as const,
  connection: "sign-in:claude",
  sessionId: "s1",
};

describe("what a budget counts", () => {
  it("matches null as any, never projectless work to a project, and unknown only to any", () => {
    const work = { projectId: "p1", role: "pm" as const, connection: "connection:c1" };
    expect(budgetMatches(budget(), work)).toBe(true);
    expect(budgetMatches(budget({ projectId: "p1", role: "pm" }), work)).toBe(true);
    expect(budgetMatches(budget({ role: "agent" }), work)).toBe(false);
    expect(budgetMatches(budget({ projectId: "p1" }), { ...work, projectId: null })).toBe(false);
    expect(budgetMatches(budget(), { ...work, projectId: null })).toBe(true);
    expect(budgetMatches(budget({ connection: "connection:c1" }), work)).toBe(true);
    expect(
      budgetMatches(budget({ connection: "sign-in:claude" }), { ...work, connection: "unknown" }),
    ).toBe(false);
    expect(budgetMatches(budget(), { ...work, connection: "unknown" })).toBe(true);
  });

  it("knows when an edit changes what or when it counts", () => {
    expect(budgetScopeChanged(budget(), budget({ limitUsd: 99, stop: false }))).toBe(false);
    for (const change of [
      { projectId: "p2" },
      { role: "pm" as const },
      { connection: "sign-in:codex" },
      { perRun: true },
      { period: "daily" as const },
    ]) {
      expect(budgetScopeChanged(budget(), budget(change))).toBe(true);
    }
  });
});

describe("the evaluator", () => {
  it("stops only once enforced, at the limit, and not when allowed", () => {
    const rows = [row(), row({ turnId: "t2" })];
    expect(evaluateBudget(budget(), rows, clock())).toMatchObject({
      state: "exceeded",
      spentUsd: 12,
      stopping: true,
    });
    expect(evaluateBudget(budget(), rows, clock({ enforced: false })).stopping).toBe(false);
    expect(evaluateBudget(budget({ stop: false }), rows, clock()).stopping).toBe(false);
    const allowances = [{ budgetId: "b1", period: "2026-11-01", timezone: "UTC", sessionId: null }];
    expect(evaluateBudget(budget(), rows, clock({ allowances }))).toMatchObject({
      allowed: true,
      stopping: false,
    });
    // An allowance made in another timezone is about another period.
    expect(
      evaluateBudget(
        budget(),
        rows,
        clock({ allowances: [{ ...one(allowances), timezone: "Asia/Kolkata" }] }),
      ).stopping,
    ).toBe(true);
  });

  it("counts each session on its own for a run budget, and lists those past the warning", () => {
    const rows = [row(), row({ turnId: "t2" }), row({ sessionId: "s2", costUsd: 3 })];
    const s = evaluateBudget(budget({ perRun: true }), rows, clock());
    expect(s).toMatchObject({ spentUsd: 12, stopping: true });
    expect(s.runs).toEqual([
      { sessionId: "s1", spentUsd: 12, percent: 120, state: "exceeded", stopping: true },
    ]);
  });

  it("counts a daily budget's day only", () => {
    const rows = [row({ day: "2026-11-06" }), row({ turnId: "t2" })];
    expect(evaluateBudget(budget({ period: "daily" }), rows, clock()).spentUsd).toBe(6);
  });
});

describe("the gate", () => {
  const rows = [row(), row({ turnId: "t2" })];

  it("holds nothing while budgets aren't enforced", () => {
    expect(budgetHolds([budget()], rows, target, clock({ enforced: false }), names)).toEqual([]);
  });

  it("names every budget that stops the target, in their order, and says why", () => {
    const holds = budgetHolds(
      [
        budget({ id: "a", limitUsd: 20 }),
        budget({ id: "b" }),
        budget({ id: "c", projectId: "p1", limitUsd: 5 }),
      ],
      rows,
      target,
      clock(),
      names,
    );
    expect(holds.map((h) => h.budgetId)).toEqual(["b", "c"]);
    expect(holds[0]?.reason).toBe("Monthly budget for All projects: $12.00 of $10.00");
  });

  it("never stops a new start by a run budget, and allows one session at a time", () => {
    const run = budget({ perRun: true });
    expect(budgetHolds([run], rows, { ...target, sessionId: null }, clock(), names)).toEqual([]);
    expect(budgetHolds([run], rows, target, clock(), names)).toHaveLength(1);
    const allowances = [{ budgetId: "b1", period: "2026-11-01", timezone: "UTC", sessionId: "s2" }];
    expect(budgetHolds([run], rows, target, clock({ allowances }), names)).toHaveLength(1);
    one(allowances).sessionId = "s1";
    expect(budgetHolds([run], rows, target, clock({ allowances }), names)).toEqual([]);
  });

  it("passes a connection a budget names only for that connection", () => {
    const b = budget({ connection: "connection:c1" });
    const onC1 = [row({ connectionId: "c1" }), row({ turnId: "t2", connectionId: "c1" })];
    expect(
      budgetHolds([b], onC1, { ...target, connection: "connection:c1" }, clock(), names),
    ).toHaveLength(1);
    expect(budgetHolds([b], onC1, target, clock(), names)).toEqual([]);
  });
});

// ------------------------------------------------------------------ the service

let dir: string;
let database: Database;
let store: EventStore;

const session = (extra: Partial<Session> = {}): Session => ({
  ...sampleSession,
  provider: "claude",
  model: "claude-sonnet-5-5",
  ...extra,
});

function emit(sessionId: string, ...events: AgentEvent[]) {
  store.append(events.map((e) => agentEventToNewEvent(sessionId, e)));
}

function turn(sessionId: string, turnId: string, report: Usage) {
  emit(
    sessionId,
    { type: "turn.started", threadId: "t", turnId },
    { type: "usage.updated", threadId: "t", turnId, usage: report },
    { type: "turn.completed", threadId: "t", turnId },
  );
}

function service(enforceBudgets?: boolean): UsageService {
  return new UsageService({
    db: database.db,
    store,
    settingsFile: join(dir, "usage-settings.json"),
    now: () => NOW,
    enforceBudgets,
  });
}

const items = (): InboxItem[] => database.db.select().from(inboxItems).all().map(rowToInbox);

/** An ordinary notice, which a bulk dismiss closes. */
const notice = (id: string): InboxItem => ({
  id,
  kind: "message",
  status: "open",
  priority: "normal",
  notify: "needs_you",
  title: "A notice",
  body: "",
  projectId: null,
  sessionId: null,
  threadId: null,
  itemId: null,
  requestId: null,
  issue: null,
  pr: null,
  automationRunId: null,
  createdAt: new Date(NOW).toISOString(),
  updatedAt: new Date(NOW).toISOString(),
  resolvedAt: null,
  resolution: null,
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-budgets-"));
  database = openDatabase(join(dir, "agent-rishi.db"));
  store = new EventStore(database.db);
  store.append([{ type: "session.created", sessionId: "s1", payload: { session: session() } }]);
  emit("s1", { type: "thread.started", thread: { id: "t" } });
});

afterEach(async () => {
  database.close();
  await removeTree(dir);
  vi.useRealTimers();
});

describe("budget settings", () => {
  it("enforces saved Stop budgets on startup and keeps older alert-only budgets", () => {
    writeFileSync(
      join(dir, "usage-settings.json"),
      JSON.stringify({
        timezone: "UTC",
        budgets: [
          { id: "old", projectId: null, period: "daily", limitUsd: 1 },
          budget({ id: "saved-stop", limitUsd: 1 }),
        ],
      }),
    );
    turn("s1", "spent-before-startup", { inputTokens: 10, costUsd: 2 });
    const usage = service();
    usage.start();
    try {
      expect(usage.settingsResponse().enforced).toBe(true);
      expect(usage.budgetGate(target).map((hold) => hold.budgetId)).toEqual(["saved-stop"]);
      expect(items().filter((item) => item.kind === "budget_stop")).toMatchObject([
        { status: "open", budget: { budgetId: "saved-stop" } },
      ]);
    } finally {
      usage.stop();
    }
  });

  it("adds a budget with Stop on, reads an older one as alert only, and refuses a stale save", () => {
    writeFileSync(
      join(dir, "usage-settings.json"),
      JSON.stringify({
        timezone: "UTC",
        budgets: [{ id: "old", projectId: null, period: "daily", limitUsd: 5 }],
      }),
    );
    const usage = service(false);
    expect(usage.settings().budgets[0]).toMatchObject({
      id: "old",
      stop: false,
      role: null,
      perRun: false,
    });
    const added = usage.addBudget({ projectId: null, period: "monthly", limitUsd: 20 });
    expect(added.settings.budgets[1]).toMatchObject({ stop: true, limitUsd: 20 });
    expect(added.enforced).toBe(false);
    const revision = added.settings.revision;
    const owner = { prices: [], rateLimitWarnPercent: 85, timezone: "UTC" };
    expect(() => usage.updateSettings({ ...owner, revision: revision - 1, budgets: [] })).toThrow(
      /changed since you opened them/,
    );
    // A request that leaves the owner's fields out is refused, never filled with defaults.
    expect(() => usage.updateSettings({ revision })).toThrow();
    expect(() =>
      usage.updateSettings({ ...owner, revision, budgets: [], timezone: "Mars/Base" }),
    ).toThrow(/timezone/);
    expect(usage.settings().budgets).toHaveLength(2);
    const saved = usage.updateSettings({
      ...owner,
      revision,
      budgets: usage.settings().budgets,
      rateLimitWarnPercent: 90,
    });
    expect(saved.settings).toMatchObject({ rateLimitWarnPercent: 90, revision: revision + 1 });
  });

  it("refuses the second of two changes made on the same revision, and sees a hand edit", () => {
    const usage = service(false);
    usage.saveSettings({ timezone: "UTC", budgets: [budget()] });
    const { revision } = usage.settings();
    usage.updateBudget("b1", { revision, limitUsd: 20 });
    expect(() => usage.updateBudget("b1", { revision, limitUsd: 30 })).toThrow(/changed since/);
    expect(() => usage.removeBudget("b1", revision)).toThrow(/changed since/);
    expect(usage.settings().budgets[0]?.limitUsd).toBe(20);
    // A field left out of a change stays as it is.
    expect(usage.settings().budgets[0]?.stop).toBe(true);
    // Edited by hand meanwhile: a change on the revision read before is refused.
    const before = usage.settings().revision;
    const file = join(dir, "usage-settings.json");
    writeFileSync(file, JSON.stringify({ ...usage.settings(), revision: before + 5 }));
    expect(() => usage.raiseBudget("b1", 40, before)).toThrow(/changed since/);
    expect(() => usage.updateBudget("nope", { revision: before + 5, limitUsd: 1 })).toThrow(
      /No budget/,
    );
    // Edited by hand without moving the revision: still a new revision, so an older change is
    // refused, and the hand edit isn't overwritten.
    const read = usage.settings().revision;
    writeFileSync(file, JSON.stringify({ ...usage.settings(), rateLimitWarnPercent: 60 }));
    expect(() => usage.raiseBudget("b1", 40, read)).toThrow(/changed since/);
    const now = usage.settings();
    expect(now).toMatchObject({ rateLimitWarnPercent: 60 });
    expect(now.revision).toBeGreaterThan(read);
    usage.raiseBudget("b1", 40, now.revision);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ rateLimitWarnPercent: 60 });
  });

  it("doesn't overwrite a hand edit when a stop starts, and ends a stop whose scope it changed", async () => {
    const usage = service(true);
    usage.saveSettings({ timezone: "UTC", budgets: [budget({ limitUsd: 1 })] });
    const file = join(dir, "usage-settings.json");
    // A hand edit, then usage that starts a stop (its episode is written).
    writeFileSync(file, JSON.stringify({ ...usage.settings(), rateLimitWarnPercent: 60 }));
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    await usage.checkAlerts();
    const stored = JSON.parse(readFileSync(file, "utf8"));
    expect(stored).toMatchObject({ rateLimitWarnPercent: 60 });
    expect(stored.episodes).toMatchObject([{ state: "open" }]);
    // A hand edit that moves the budget to a project ends its stop, as the owner's edit would.
    writeFileSync(
      file,
      JSON.stringify({ ...stored, budgets: [{ ...stored.budgets[0], projectId: "p9" }] }),
    );
    await usage.checkAlerts();
    expect(JSON.parse(readFileSync(file, "utf8")).episodes).toMatchObject([{ state: "cleared" }]);
  });

  it("drops allowances when a budget's scope or the timezone changes", () => {
    const usage = service(true);
    usage.saveSettings({ timezone: "UTC", budgets: [budget()] });
    usage.allowBudget("b1", null, usage.settings().revision);
    const { revision, budgets } = usage.settings();
    usage.updateSettings({
      revision,
      prices: [],
      budgets: budgets.map((b) => ({ ...b, limitUsd: 50 })),
      rateLimitWarnPercent: 85,
      timezone: "UTC",
    });
    expect(usage.settings().allowances).toEqual([
      { budgetId: "b1", period: "2026-11-01", timezone: "UTC", sessionId: null },
    ]);
    usage.updateBudget("b1", { revision: usage.settings().revision, projectId: "p1" });
    expect(usage.settings().allowances).toEqual([]);
    usage.allowBudget("b1", null, usage.settings().revision);
    const now = usage.settings();
    usage.updateSettings({
      revision: now.revision,
      prices: [],
      budgets: now.budgets,
      rateLimitWarnPercent: 85,
      timezone: "Asia/Kolkata",
    });
    expect(usage.settings().allowances).toEqual([]);
  });

  it("allows a run budget one session at a time", () => {
    const usage = service(true);
    usage.saveSettings({ timezone: "UTC", budgets: [budget({ perRun: true })] });
    expect(() => usage.allowBudget("b1", null, usage.settings().revision)).toThrow(
      /one session at a time/,
    );
    usage.allowBudget("b1", "s1", usage.settings().revision);
    expect(usage.settings().allowances[0]?.sessionId).toBe("s1");
  });

  it("counts days in the machine's timezone when the file names one it doesn't know", () => {
    writeFileSync(join(dir, "usage-settings.json"), JSON.stringify({ timezone: "Mars/Base" }));
    const log = vi.fn();
    const usage = new UsageService({
      db: database.db,
      store,
      settingsFile: join(dir, "usage-settings.json"),
      now: () => NOW,
      log,
      enforceBudgets: true,
    });
    expect(() => usage.start()).not.toThrow();
    expect(usage.timezone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/Mars\/Base/));
    usage.stop();
  });
});

describe("with the switch off (until F10b4)", () => {
  it("holds nothing, asks nothing, alerts as today, and leaves stop state alone", async () => {
    const file = join(dir, "usage-settings.json");
    // A stop item and episode from an earlier run with budgets enforced.
    const enforced = service(true);
    enforced.saveSettings({ timezone: "UTC", budgets: [budget({ limitUsd: 1 })] });
    turn("s1", "u0", { inputTokens: 10, costUsd: 1.5 });
    await enforced.checkAlerts();
    const open = items().filter((i) => i.kind === "budget_stop");
    expect(open).toHaveLength(1);

    const usage = service(false);
    usage.start();
    const bytes = readFileSync(file, "utf8");
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    expect(usage.budgetGate({ ...target, projectId: null })).toEqual([]);
    const raised = await usage.checkAlerts();
    expect(raised.map((i) => i.id)).toEqual(["inbox:usage:budget:b1:2026-11-01:exceeded"]);
    expect(usage.budgets().budgets[0]).toMatchObject({ state: "exceeded", stopping: false });
    // Nothing about stops changes while off: the file and the open item stay as they are.
    expect(readFileSync(file, "utf8")).toBe(bytes);
    expect(items().find((i) => i.id === open[0]?.id)?.status).toBe("open");
    // Stop-specific actions are refused.
    expect(() => usage.allowBudget("b1", null, usage.settings().revision)).toThrow(
      /don't stop work yet/,
    );
    expect(() => usage.answerBudgetStop(one(open), { decision: "allow" })).toThrow(
      /don't stop work yet/,
    );
    // Its item isn't listed while off, and can't be dismissed (which would change the stop).
    const inbox = new InboxService(database.db, store, () => async () => undefined);
    inbox.setBudgetStops({
      keep: (item) => usage.keepBudgetStop(item),
      enforced: () => usage.enforced(),
    });
    expect(inbox.list().map((i) => i.id)).not.toContain(open[0]?.id);
    expect(inbox.counts().byKind.budget_stop).toBeUndefined();
    await expect(inbox.resolve(one(open).id, { status: "dismissed" })).rejects.toThrow(
      /don't stop work yet/,
    );
    expect(inbox.dismissMany({ ids: [one(open).id] })).toMatchObject({ dismissed: 0, kept: 0 });
    expect(inbox.openStatuses()).toHaveLength(inbox.list().length);
    expect(readFileSync(file, "utf8")).toBe(bytes);
    usage.stop();
  });

  it("doesn't read the settings at start", () => {
    const file = join(dir, "usage-settings.json");
    writeFileSync(file, "{ broken");
    const usage = service(false);
    usage.start();
    expect(usage.budgetGate(target)).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("{ broken");
    usage.stop();
  });
});

describe("with the switch on", () => {
  let usage: UsageService;
  let inbox: InboxService;

  beforeEach(() => {
    usage = service(true);
    usage.start();
    inbox = new InboxService(database.db, store, () => async () => undefined);
    inbox.setBudgetStops({
      keep: (item) => usage.keepBudgetStop(item),
      enforced: () => usage.enforced(),
    });
    usage.saveSettings({ timezone: "UTC", budgets: [budget({ limitUsd: 1 })] });
  });

  afterEach(() => usage.stop());

  const stops = () => items().filter((i) => i.kind === "budget_stop");
  const openStop = async () => {
    await usage.checkAlerts();
    return one(stops().filter((i) => i.status === "open"));
  };

  it("sees usage as it arrives, holds the scope, and asks once per stop, with its warning", async () => {
    const t = { ...target, projectId: null };
    expect(usage.budgetGate(t)).toEqual([]);
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    expect(usage.budgetGate(t).map((h) => h.budgetId)).toEqual(["b1"]);
    await usage.checkAlerts();
    await usage.checkAlerts();
    expect(stops()).toHaveLength(1);
    expect(one(stops())).toMatchObject({
      priority: "high",
      budget: { budgetId: "b1", spentUsd: 1.5, limitUsd: 1, sessionId: null },
    });
    // Straight past the limit: the warning is raised, the exceeded alert isn't.
    const alerts = items()
      .filter((i) => i.kind === "message")
      .map((i) => i.id);
    expect(alerts).toEqual(["inbox:usage:budget:b1:2026-11-01:warning"]);
  });

  it("raises the limit above what is spent, unrounded, and a raised limit reached again asks again", async () => {
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.0000004 });
    const item = await openStop();
    expect(() => usage.answerBudgetStop(item, { decision: "raise", limitUsd: 1.0000002 })).toThrow(
      /above what is spent/,
    );
    const answered = usage.answerBudgetStop(item, { decision: "raise", limitUsd: 5 });
    expect(answered).toMatchObject({
      status: "resolved",
      resolution: { decision: "raise", limitUsd: 5 },
    });
    expect(usage.budgetGate({ ...target, projectId: null })).toEqual([]);
    expect(usage.settings().episodes[0]?.state).toBe("cleared");
    turn("s1", "u2", { inputTokens: 10, costUsd: 4 });
    const again = await openStop();
    expect(again.id).not.toBe(item.id);
  });

  it("allows the rest of the period", async () => {
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    usage.answerBudgetStop(await openStop(), { decision: "allow" });
    expect(usage.budgetGate({ ...target, projectId: null })).toEqual([]);
    expect(usage.budgets().budgets[0]).toMatchObject({ allowed: true, stopping: false });
  });

  it("keeps it stopped without asking again, also when dismissed", async () => {
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    const item = await openStop();
    const dismissed = await inbox.resolve(item.id, { status: "dismissed" });
    expect(dismissed).toMatchObject({ status: "dismissed", resolution: { decision: "keep" } });
    expect(usage.settings().episodes[0]?.state).toBe("kept");
    await usage.checkAlerts();
    expect(stops().filter((i) => i.status === "open")).toEqual([]);
    expect(usage.budgetGate({ ...target, projectId: null })).toHaveLength(1);
  });

  it("refuses a resolve without an answer, an answer to a stop that cleared, and a stale card", async () => {
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    const item = await openStop();
    await expect(inbox.resolve(item.id, { status: "resolved" })).rejects.toThrow(/raise the limit/);
    // Stop turned off elsewhere: the card can't change the budget any more (its item was
    // settled as the change was reconciled).
    usage.updateBudget("b1", { revision: usage.settings().revision, stop: false });
    expect(() => usage.answerBudgetStop(item, { decision: "allow" })).toThrow(/already answered/);
    expect(usage.settings().allowances).toEqual([]);
    // ...and the stop's open item is settled.
    expect(items().find((i) => i.id === item.id)).toMatchObject({
      status: "resolved",
      resolution: { by: "agent-rishi" },
    });
  });

  it("checks a stale card in the write, while its item is still open", async () => {
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    const item = await openStop();
    // The Inbox can't be written for a while, so the card stays open.
    const append = store.append.bind(store);
    const spy = vi.spyOn(store, "append").mockImplementation((events) => {
      if (events.some((e) => e.type === "inbox.updated")) throw new Error("inbox down");
      return append(events);
    });
    usage.updateBudget("b1", { revision: usage.settings().revision, stop: false });
    expect(status(item.id)?.status).toBe("open");
    let caught: unknown;
    try {
      usage.answerBudgetStop(item, { decision: "allow" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: "stale_answer" });
    // A dismissal of the stale card doesn't keep a stop that is over.
    expect(() => usage.keepBudgetStop(item)).toThrow(/inbox down/);
    expect(usage.settings().episodes.map((e) => e.state)).toEqual(["cleared"]);
    expect(usage.settings().allowances).toEqual([]);
    spy.mockRestore();
    await usage.checkAlerts();
    expect(status(item.id)).toMatchObject({
      status: "resolved",
      resolution: { by: "agent-rishi" },
    });
  });

  it("checks a card against new prices in the write, its episode still open", async () => {
    // Usage priced from the table: 750k input tokens of Sonnet 5.5 at $2 per million.
    turn("s1", "u1", { inputTokens: 750_000 });
    const item = await openStop();
    const failing = vi
      .spyOn(usage as unknown as { reconcileStops(): unknown }, "reconcileStops")
      .mockImplementation(() => {
        throw new Error("pass failed");
      });
    const s = usage.settings();
    const cheaper = {
      provider: "claude",
      model: "claude-sonnet-5-5",
      inputPerMTok: 0.5,
      outputPerMTok: 10,
      cacheReadPerMTok: 0.1,
      cacheWritePerMTok: 2.5,
      asOf: TODAY,
    };
    usage.updateSettings({
      revision: s.revision,
      prices: [cheaper],
      budgets: s.budgets,
      rateLimitWarnPercent: s.rateLimitWarnPercent,
      timezone: s.timezone,
    });
    expect(usage.settings().episodes.map((e) => e.state)).toEqual(["open"]);
    let caught: unknown;
    try {
      usage.answerBudgetStop(item, { decision: "allow" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: "stale_answer" });
    expect(usage.keepBudgetStop(item)).toMatchObject({ status: "dismissed" });
    expect(usage.settings().episodes.map((e) => e.state)).toEqual(["open"]);
    failing.mockRestore();
    await usage.checkAlerts();
    expect(usage.settings().episodes.map((e) => e.state)).toEqual(["cleared"]);
  });

  it("closes a dismissal as one when its stop clears before its item is closed", async () => {
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    const item = await openStop();
    const append = store.append.bind(store);
    const spy = vi.spyOn(store, "append").mockImplementation((events) => {
      if (events.some((e) => e.type === "inbox.updated")) throw new Error("inbox down");
      return append(events);
    });
    usage.keepBudgetStop(item);
    expect(status(item.id)?.status).toBe("open");
    // An older file's dismissal (no answer written), then the stop clears.
    editFile((s) => {
      s.episodes[0].answer = null;
      s.episodes[0].dismissed = false;
    });
    emit("s1", {
      type: "usage.updated",
      threadId: "t",
      turnId: "u1",
      usage: { inputTokens: 10, costUsd: 0.5 },
    });
    spy.mockRestore();
    await usage.checkAlerts();
    expect(status(item.id)).toMatchObject({
      status: "dismissed",
      resolution: { decision: "keep" },
    });
  });

  it("refuses writes once the revision can't go higher", () => {
    editFile((s) => {
      s.revision = Number.MAX_SAFE_INTEGER;
    });
    const restarted = service(true);
    expect(() => restarted.addBudget({ projectId: null, period: "monthly", limitUsd: 20 })).toThrow(
      /can't go higher/,
    );
  });

  it("writes nothing for a change that changes nothing", () => {
    const { revision } = usage.settings();
    usage.updateBudget("b1", { revision });
    expect(usage.settings().revision).toBe(revision);
  });

  it("keeps bulk dismiss away from it", async () => {
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    const item = await openStop();
    inbox.put(notice("n1"));
    inbox.put(notice("n2"));
    const byFilter = inbox.dismissMany({ filter: {} });
    const byIds = inbox.dismissMany({ ids: [item.id, "n2"] });
    expect(byFilter.ids).not.toContain(item.id);
    expect(byFilter.ids).toEqual(expect.arrayContaining(["n1", "n2"]));
    inbox.restoreMany(["n2"]);
    expect(inbox.dismissMany({ ids: [item.id, "n2"] })).toMatchObject({
      dismissed: 1,
      ids: ["n2"],
      kept: 1,
    });
    expect(byIds).toMatchObject({ dismissed: 0, kept: 1 });
    expect(items().find((i) => i.id === item.id)?.status).toBe("open");
    expect(usage.settings().episodes[0]?.state).toBe("open");
  });

  it("repairs a crash between an episode's write and its item", async () => {
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    const item = await openStop();
    // As if the server stopped after writing the episode, before its item: the item is gone.
    database.db.delete(inboxItems).run();
    await usage.checkAlerts();
    expect(one(stops())).toMatchObject({ id: item.id, status: "open" });
    // As if it stopped after keeping the episode, before closing its item.
    const file = join(dir, "usage-settings.json");
    const settings = JSON.parse(readFileSync(file, "utf8"));
    settings.episodes[0].state = "kept";
    settings.revision += 1;
    writeFileSync(file, JSON.stringify(settings));
    const restarted = service(true);
    await restarted.checkAlerts();
    expect(one(stops())).toMatchObject({ status: "dismissed", resolution: { decision: "keep" } });
  });

  it("closes an answered stop's item with its answer after a crash", async () => {
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    const item = await openStop();
    // As if the server stopped after writing the answer, before closing its item.
    const file = join(dir, "usage-settings.json");
    const settings = JSON.parse(readFileSync(file, "utf8"));
    settings.budgets[0].limitUsd = 5;
    settings.episodes[0].state = "cleared";
    settings.episodes[0].answer = { decision: "raise", limitUsd: 5 };
    settings.revision += 1;
    writeFileSync(file, JSON.stringify(settings));
    await service(true).checkAlerts();
    expect(items().find((i) => i.id === item.id)).toMatchObject({
      status: "resolved",
      resolution: { decision: "raise", limitUsd: 5 },
    });
  });

  it("asks again at a new limit that still stops, and refuses the old card", async () => {
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    const item = await openStop();
    usage.updateBudget("b1", { revision: usage.settings().revision, limitUsd: 1.2 });
    expect(items().find((i) => i.id === item.id)?.status).toBe("resolved");
    const again = one(stops().filter((i) => i.status === "open"));
    expect(again.budget).toMatchObject({ limitUsd: 1.2 });
    expect(() => usage.answerBudgetStop(item, { decision: "allow" })).toThrow();
    expect(usage.settings().allowances).toEqual([]);
  });

  /** The settings file, changed by hand (or as a crash left it). */
  // biome-ignore lint/suspicious/noExplicitAny: a hand edit, of the file's JSON as it is
  const editFile = (edit: (settings: any) => void) => {
    const file = join(dir, "usage-settings.json");
    const settings = JSON.parse(readFileSync(file, "utf8"));
    edit(settings);
    writeFileSync(file, JSON.stringify(settings));
  };
  const status = (id: string) => items().find((i) => i.id === id);

  it("closes an item with the answer written for it, not a later dismissal", async () => {
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    const item = await openStop();
    // The answer was written and its item not closed (an Inbox write failed).
    editFile((s) => {
      s.budgets[0].limitUsd = 5;
      s.episodes[0].state = "cleared";
      s.episodes[0].answer = { decision: "raise", limitUsd: 5 };
    });
    // ...and the full pass that would apply it fails: the dismissal applies it itself.
    const failing = vi
      .spyOn(usage as unknown as { reconcileStops(): unknown }, "reconcileStops")
      .mockImplementation(() => {
        throw new Error("pass failed");
      });
    expect(await inbox.resolve(item.id, { status: "dismissed" })).toMatchObject({
      status: "resolved",
      resolution: { decision: "raise", limitUsd: 5 },
    });
    failing.mockRestore();
  });

  it("refuses a new answer and applies the one written, when the pass that would apply it failed", async () => {
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    const item = await openStop();
    editFile((s) => {
      s.episodes[0].state = "kept";
      s.episodes[0].answer = { decision: "keep" };
    });
    const failing = vi
      .spyOn(usage as unknown as { reconcileStops(): unknown }, "reconcileStops")
      .mockImplementation(() => {
        throw new Error("pass failed");
      });
    // The answer reads the file itself: the pass that would have read it fails.
    expect(() => usage.answerBudgetStop(item, { decision: "allow" })).toThrow(/already answered/);
    failing.mockRestore();
    expect(status(item.id)).toMatchObject({ status: "resolved", resolution: { decision: "keep" } });
    expect(usage.settings().allowances).toEqual([]);
  });

  it("closes a dismissal written before the stop cleared as a dismissal", async () => {
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    const item = await openStop();
    editFile((s) => {
      s.episodes[0].state = "cleared";
      s.episodes[0].answer = { decision: "keep" };
      s.episodes[0].dismissed = true;
    });
    await usage.checkAlerts();
    expect(status(item.id)).toMatchObject({
      status: "dismissed",
      resolution: { decision: "keep" },
    });
  });

  it("writes a hand edit back with its revision, and keeps its cleanup through a second edit", async () => {
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    const item = await openStop();
    // Earlier passes (from usage) have run and pending alert checks are cancelled, so only the
    // refused request can arrange the repair.
    await new Promise((resolve) => setImmediate(resolve));
    usage.stop();
    expect(status(item.id)?.status).toBe("open");
    const read = usage.settings().revision;
    editFile((s) => {
      s.budgets[0].projectId = "p9";
    });
    expect(() => usage.raiseBudget("b1", 40, read)).toThrow(/changed since/);
    const file = join(dir, "usage-settings.json");
    const written = JSON.parse(readFileSync(file, "utf8"));
    expect(written.revision).toBeGreaterThan(read);
    expect(written.episodes).toMatchObject([{ state: "cleared" }]);
    // A second hand edit, before the stop pass the refused request arranged.
    editFile((s) => {
      s.rateLimitWarnPercent = 70;
    });
    expect(status(item.id)?.status).toBe("open");
    // That pass settles the old card, keeps the first edit's cleanup and takes in the second.
    await new Promise((resolve) => setImmediate(resolve));
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      rateLimitWarnPercent: 70,
      episodes: [{ state: "cleared" }],
    });
    expect(status(item.id)?.status).toBe("resolved");
  });

  it("judges alerts on a hand edit made before the check", async () => {
    turn("s1", "u1", { inputTokens: 10, costUsd: 0.9 });
    editFile((s) => {
      s.budgets[0].limitUsd = 100;
    });
    await usage.checkAlerts();
    expect(items().filter((i) => i.kind === "message")).toEqual([]);
  });

  it("settles an open item no episode refers to", async () => {
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    const item = await openStop();
    editFile((s) => {
      s.episodes = [];
    });
    await usage.checkAlerts();
    expect(status(item.id)).toMatchObject({
      status: "resolved",
      resolution: { by: "agent-rishi" },
    });
    expect(stops().filter((i) => i.status === "open")).toHaveLength(1);
  });

  it("delivers a reset notice after the usage events it was read during", async () => {
    const seen: Array<{ seq: number; type: string }> = [];
    store.subscribe((batch) => {
      for (const e of batch) seen.push({ seq: e.seq, type: e.type });
    });
    writeFileSync(join(dir, "usage-settings.json"), "{ broken");
    turn("s1", "u1", { inputTokens: 10, costUsd: 0.1 });
    await new Promise((resolve) => setImmediate(resolve));
    const seqs = seen.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    const usageAt = seen.findIndex((e) => e.type === "agent.usage.updated");
    const noticeAt = seen.findIndex((e) => e.type === "inbox.created");
    expect(usageAt).toBeGreaterThanOrEqual(0);
    expect(noticeAt).toBeGreaterThan(usageAt);
  });

  it("sees a stop clear and start again between two ticks as two stops", async () => {
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    const item = await openStop();
    await inbox.resolve(item.id, { status: "dismissed" });
    // The turn's cost is corrected below the limit, then a new turn crosses it, before a tick.
    emit("s1", {
      type: "usage.updated",
      threadId: "t",
      turnId: "u1",
      usage: { inputTokens: 10, costUsd: 0.5 },
    });
    turn("s1", "u2", { inputTokens: 10, costUsd: 0.8 });
    await usage.checkAlerts();
    const open = one(stops().filter((i) => i.status === "open"));
    expect(open.id).not.toBe(item.id);
    expect(usage.settings().episodes.map((e) => e.state)).toEqual(["cleared", "open"]);
  });

  it("asks per session for a run budget", async () => {
    usage.saveSettings({ timezone: "UTC", budgets: [budget({ perRun: true, limitUsd: 1 })] });
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    const item = await openStop();
    expect(item).toMatchObject({ sessionId: "s1", budget: { sessionId: "s1" } });
    expect(usage.budgetGate(target)).toHaveLength(1);
    expect(usage.budgetGate({ ...target, sessionId: null })).toEqual([]);
    usage.answerBudgetStop(item, { decision: "allow" });
    expect(usage.settings().allowances).toEqual([
      { budgetId: "b1", period: "2026-11-01", timezone: "UTC", sessionId: "s1" },
    ]);
  });
});

describe("periods", () => {
  it("ends a stop at a new month with no usage, settles its item, and then forgets it", async () => {
    let now = NOW;
    const usage = new UsageService({
      db: database.db,
      store,
      settingsFile: join(dir, "usage-settings.json"),
      now: () => now,
      enforceBudgets: true,
    });
    usage.saveSettings({ timezone: "UTC", budgets: [budget({ limitUsd: 1 })] });
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    await usage.checkAlerts();
    const item = one(items().filter((i) => i.kind === "budget_stop"));
    now = Date.parse("2026-12-01T00:30:00.000Z");
    vi.setSystemTime(now);
    expect(usage.budgetGate({ ...target, projectId: null })).toEqual([]);
    await usage.checkAlerts();
    expect(items().find((i) => i.id === item.id)).toMatchObject({ status: "resolved" });
    expect(usage.settings().episodes).toEqual([]);
  });

  it("drops an allowance once its period is over", async () => {
    let now = NOW;
    const usage = new UsageService({
      db: database.db,
      store,
      settingsFile: join(dir, "usage-settings.json"),
      now: () => now,
      enforceBudgets: true,
    });
    usage.saveSettings({ timezone: "UTC", budgets: [budget({ period: "daily", limitUsd: 1 })] });
    usage.allowBudget("b1", null, usage.settings().revision);
    expect(usage.settings().allowances).toHaveLength(1);
    now = Date.parse("2026-11-08T10:00:00.000Z");
    await usage.checkAlerts();
    expect(usage.settings().allowances).toEqual([]);
  });

  it("counts again in a new timezone and ends the old period's stop", async () => {
    const usage = service(true);
    usage.saveSettings({ timezone: "UTC", budgets: [budget({ period: "daily", limitUsd: 1 })] });
    store.append([
      {
        type: "session.created",
        sessionId: "s2",
        payload: { session: session({ id: "s2" }) },
      },
    ]);
    emit("s2", { type: "thread.started", thread: { id: "t" } });
    turn("s2", "u1", { inputTokens: 10, costUsd: 1.5 });
    await usage.checkAlerts();
    const item = one(items().filter((i) => i.kind === "budget_stop"));
    const s = usage.settings();
    usage.updateSettings({
      revision: s.revision,
      prices: [],
      budgets: s.budgets,
      rateLimitWarnPercent: 85,
      timezone: "Pacific/Kiritimati",
    });
    // The old period's stop ended and its item is settled; the spend falls on the same local day
    // in the new timezone (15:00 UTC is 05:00 the next day there), so a new stop starts there.
    expect(items().find((i) => i.id === item.id)?.status).toBe("resolved");
    const episodes = usage.settings().episodes;
    expect(episodes.find((e) => e.inboxItemId === item.id)?.state).toBe("cleared");
    expect(episodes.filter((e) => e.state === "open")).toMatchObject([
      { timezone: "Pacific/Kiritimati", period: "2026-11-08" },
    ]);
  });
});

describe("the day check", () => {
  it("turns a period over with no usage: the gate, the status and the Inbox together", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "setImmediate", "setTimeout"] });
    vi.setSystemTime(NOW);
    let now = NOW;
    const usage = new UsageService({
      db: database.db,
      store,
      settingsFile: join(dir, "usage-settings.json"),
      now: () => now,
      enforceBudgets: true,
      alertDelayMs: 10,
    });
    usage.saveSettings({ timezone: "UTC", budgets: [budget({ period: "daily", limitUsd: 1 })] });
    usage.start();
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    await vi.advanceTimersByTimeAsync(100);
    const item = one(items().filter((i) => i.kind === "budget_stop" && i.status === "open"));
    const t = { ...target, projectId: null };
    expect(usage.budgetGate(t)).toHaveLength(1);
    now = Date.parse("2026-11-08T00:01:00.000Z");
    vi.setSystemTime(now);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(usage.budgetGate(t)).toEqual([]);
    expect(usage.budgets().budgets[0]).toMatchObject({ state: "ok", stopping: false });
    expect(items().find((i) => i.id === item.id)?.status).toBe("resolved");
    usage.stop();
  });
});

describe("the spend index", () => {
  it("never counts stale rows when not kept up to date, nor days after today", () => {
    const usage = service(true);
    usage.saveSettings({ timezone: "UTC", budgets: [budget({ limitUsd: 1 })] });
    const t = { ...target, projectId: null };
    // Not started: no subscription, so each read loads the month again.
    expect(usage.budgetGate(t)).toEqual([]);
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    expect(usage.budgetGate(t)).toHaveLength(1);
    // A turn dated after today (a clock that moved back) isn't counted, as reports don't.
    usage.updateBudget("b1", { revision: usage.settings().revision, limitUsd: 2 });
    database.db
      .update(usageLedger)
      .set({ ts: "2026-11-09T10:00:00.000Z" })
      .where(eq(usageLedger.turnId, "u1"))
      .run();
    turn("s1", "u2", { inputTokens: 10, costUsd: 1 });
    expect(usage.budgetGate(t)).toEqual([]);
  });

  it("counts a turn dated later in the month once its day comes, with no usage between", () => {
    let now = NOW;
    turn("s1", "u1", { inputTokens: 10, costUsd: 1.5 });
    database.db
      .update(usageLedger)
      .set({ ts: "2026-11-20T10:00:00.000Z" })
      .where(eq(usageLedger.turnId, "u1"))
      .run();
    const usage = new UsageService({
      db: database.db,
      store,
      settingsFile: join(dir, "usage-settings.json"),
      now: () => now,
      enforceBudgets: true,
    });
    usage.start();
    usage.saveSettings({ timezone: "UTC", budgets: [budget({ limitUsd: 1 })] });
    const t = { ...target, projectId: null };
    expect(usage.budgetGate(t)).toEqual([]);
    now = Date.parse("2026-11-20T12:00:00.000Z");
    expect(usage.budgetGate(t)).toHaveLength(1);
    usage.stop();
  });
});
