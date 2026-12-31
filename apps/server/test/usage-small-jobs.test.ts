import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings, type UsageBudget } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { usageLedger } from "../src/db/schema-usage";
import { EventStore } from "../src/events/store";
import type { RunnerPort } from "../src/services/runner-port";
import { UsageService } from "../src/services/usage/usage-service";
import {
  OneShotFailed,
  type OneShotPort,
  ProviderUtilityService,
  runnerOneShot,
} from "../src/services/utility";
import { utilityHold, utilityLedger } from "../src/services/utility-wiring";
import { removeTree } from "./support/remove-tree";

/** What small jobs on the utility model use is in Usage and budgets (#150, §7.4). */

const NOW = Date.parse("2026-11-07T15:00:00.000Z");
const TODAY = "2026-11-07";

let dir: string;
let database: Database;
let store: EventStore;
let usage: UsageService;

const budget = (extra: Partial<UsageBudget> = {}): UsageBudget => ({
  id: "b1",
  projectId: "p1",
  period: "monthly",
  limitUsd: 1,
  warnAtPercent: 80,
  enabled: true,
  role: null,
  connection: null,
  perRun: false,
  stop: true,
  ...extra,
});

function start(budgets: UsageBudget[] = []) {
  writeFileSync(join(dir, "usage-settings.json"), JSON.stringify({ timezone: "UTC", budgets }));
  usage = new UsageService({
    db: database.db,
    store,
    settingsFile: join(dir, "usage-settings.json"),
    billing: async () => ({ claude: "api" }),
    now: () => NOW,
  });
  usage.start();
}

/** The utility service as the container wires it, on a scripted port. */
function utility(port: OneShotPort) {
  return new ProviderUtilityService({
    settings: () => Settings.parse({}),
    oneShot: port,
    warn: () => undefined,
    held: utilityHold((target) => usage.budgetGate(target)),
    record: utilityLedger(store),
  });
}

function port(answer: () => Promise<Awaited<ReturnType<OneShotPort["oneShot"]>>>) {
  const calls: string[] = [];
  const p: OneShotPort = {
    available: () => ["claude"],
    oneShot: async (id) => {
      calls.push(id);
      return answer();
    },
  };
  return { port: p, calls };
}

const counted = { inputTokens: 100, outputTokens: 10, costUsd: 0.6 };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-small-jobs-"));
  database = openDatabase(join(dir, "agent-rishi.db"));
  store = new EventStore(database.db);
});

afterEach(async () => {
  usage?.stop();
  database.close();
  await removeTree(dir);
  vi.useRealTimers();
});

describe("a small job's usage", () => {
  it("is a ledger row of its own, a 'Small jobs' line and part of its project's total", async () => {
    start();
    const { port: p } = port(async () => ({
      text: "bug",
      model: "claude-haiku-4-5",
      usage: counted,
    }));
    expect(await utility(p).complete("factory classification", "Sort it", "Issue", "p1")).toBe(
      "bug",
    );
    const rows = database.db.select().from(usageLedger).all();
    expect(rows).toEqual([
      expect.objectContaining({
        sessionId: "",
        projectId: "p1",
        provider: "claude",
        connectionId: null,
        model: "claude-haiku-4-5",
        role: "agent",
        source: "utility",
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: 0,
        reportedCostUsd: 0.6,
      }),
    ]);
    expect(rows[0]?.turnId).toMatch(/^utility:/);

    const report = await usage.report({ from: TODAY, to: TODAY });
    expect(report.totals).toMatchObject({ costUsd: 0.6, inputTokens: 100, sessions: 0 });
    expect(report.series.source).toEqual([
      expect.objectContaining({ key: "utility", label: "Small jobs", costUsd: 0.6, sessions: 0 }),
    ]);
    expect(report.automations.utilityCostUsd).toBe(0.6);
    expect(report.topSessions).toEqual([]);
    expect((await usage.projectSpend("p1")).todayUsd).toBe(0.6);
  });

  it("is priced as other usage is when the CLI reports no cost", async () => {
    start();
    const tokens = { inputTokens: 1_000_000, outputTokens: 0 };
    const { port: p } = port(async () => ({
      text: "Title",
      model: "claude-haiku-4-5",
      usage: tokens,
    }));
    await utility(p).complete("session title", "s", "p", null);
    const report = await usage.report({ from: TODAY, to: TODAY });
    expect(report.totals.costUsd).toBeGreaterThan(0);
    expect(report.totals.estimatedCostUsd).toBe(report.totals.costUsd);
  });

  it("records nothing when the CLI reported no counts, or an older runner sent none", async () => {
    start();
    const { port: p } = port(async () => ({ text: "Title", model: "haiku" }));
    await utility(p).complete("session title", "s", "p", "p1");
    // An older runner's answer: `{ text, model }` only.
    const runner = {
      request: async () => ({ text: "Title", model: "haiku" }),
      providers: () => [{ id: "claude" }],
    } as unknown as RunnerPort;
    await utility(runnerOneShot(runner)).complete("session title", "s", "p", "p1");
    expect(database.db.select().from(usageLedger).all()).toEqual([]);
  });

  it("counts a failed job that reported usage", async () => {
    start();
    const runner = {
      request: async () => ({
        text: "",
        model: "haiku",
        usage: { inputTokens: 40 },
        failed: "overloaded",
      }),
      providers: () => [{ id: "claude" }],
    } as unknown as RunnerPort;
    const oneShot = runnerOneShot(runner);
    await expect(oneShot.oneShot("claude", { prompt: "p" })).rejects.toBeInstanceOf(OneShotFailed);
    expect(await utility(oneShot).complete("session title", "s", "p", "p1")).toBeNull();
    expect(database.db.select().from(usageLedger).all()).toEqual([
      expect.objectContaining({
        source: "utility",
        projectId: "p1",
        inputTokens: 40,
        model: "haiku",
      }),
    ]);
  });
});

describe("a small job and budgets", () => {
  it("counts towards its project's budget, and is skipped once that budget is spent", async () => {
    start([budget()]);
    const { port: p, calls } = port(async () => ({
      text: "bug",
      model: "claude-haiku-4-5",
      usage: counted,
    }));
    const svc = utility(p);
    expect(await svc.complete("factory classification", "s", "p", "p1")).toBe("bug");
    expect(await svc.complete("factory classification", "s", "p", "p1")).toBe("bug");
    // $1.20 of $1.00: the budget stops the project's work, small jobs included.
    const target = {
      projectId: "p1",
      role: "agent" as const,
      connection: "sign-in:claude",
      sessionId: null,
    };
    expect(usage.budgetGate(target).map((h) => h.budgetId)).toEqual(["b1"]);
    expect(await svc.complete("factory classification", "s", "p", "p1")).toBeNull();
    expect(calls).toHaveLength(2);
    // Another project's job is not held by it.
    expect(await svc.complete("factory classification", "s", "p", "p2")).toBe("bug");
  });

  it("counts towards a budget of its provider's sign-in, not another's", async () => {
    start([budget({ projectId: null, connection: "sign-in:codex" })]);
    const { port: p } = port(async () => ({
      text: "bug",
      model: "claude-haiku-4-5",
      usage: counted,
    }));
    const svc = utility(p);
    await svc.complete("factory classification", "s", "p", "p1");
    await svc.complete("factory classification", "s", "p", "p1");
    expect(await svc.complete("factory classification", "s", "p", "p1")).toBe("bug");
    expect(usage.budgets().budgets[0]?.spentUsd ?? 0).toBe(0);
  });
});
