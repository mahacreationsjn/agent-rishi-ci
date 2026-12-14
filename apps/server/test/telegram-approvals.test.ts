import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InboxItem,
  type PlanningRun,
  planningApprovalInboxId,
  planningApprovalRevisionKey,
} from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { approvalOffer } from "../src/services/approval-channels/offers";
import {
  type TelegramApi,
  TelegramUnavailable,
  type TelegramUpdate,
} from "../src/services/approval-channels/telegram-api";
import { TelegramApprovals } from "../src/services/approval-channels/telegram-service";
import { removeTree } from "./support/remove-tree";

const stamp = "2026-12-02T00:00:00.000Z";
const BOT = "1234:abcdefghijklmnopqrstuvwxyz123456789";
const OWNER = 1205;
const chat = (id: number, type = "private") => ({ id, type });
const from = (id: number) => ({ id });
const budget = InboxItem.parse({
  id: "private-inbox-id",
  kind: "budget_stop",
  status: "open",
  priority: "high",
  notify: "needs_you",
  title: "Hidden project title",
  body: "Hidden command or secret",
  projectId: "private-project",
  sessionId: null,
  threadId: null,
  itemId: null,
  requestId: null,
  issue: null,
  pr: null,
  automationRunId: null,
  createdAt: stamp,
  updatedAt: stamp,
  resolvedAt: null,
  resolution: null,
  budget: {
    budgetId: "private-budget",
    episodeId: "episode-one",
    period: "2026-12-02",
    timezone: "UTC",
    sessionId: null,
    spentUsd: 12.5,
    limitUsd: 10,
    scopeLabel: "Hidden scope",
  },
});

function textUpdate(
  update_id: number,
  text: string,
  user = OWNER,
  type = "private",
): TelegramUpdate {
  return { update_id, message: { from: from(user), chat: chat(user, type), text } };
}

function tap(update_id: number, data: string, user = OWNER, type = "private"): TelegramUpdate {
  return {
    update_id,
    callback_query: {
      id: String(update_id),
      from: from(user),
      message: { chat: chat(user, type) },
      data,
    },
  };
}

describe("Telegram approvals", () => {
  let dir: string;
  let telegram: TelegramApprovals;
  let now: number;
  let token: string | null;
  let remote: TelegramUpdate[];
  let current: InboxItem | undefined;
  let planRun: PlanningRun | undefined;
  const decideBudget = vi.fn();
  const decidePlanning = vi.fn();
  const api = {
    username: vi.fn<TelegramApi["username"]>(async () => "rishi_test_bot"),
    updates: vi.fn<TelegramApi["updates"]>(async () => remote.splice(0)),
    send: vi.fn<TelegramApi["send"]>(async () => {}),
    answer: vi.fn<TelegramApi["answer"]>(async () => {}),
  };

  function load() {
    return new TelegramApprovals({
      file: join(dir, "telegram-approvals.json"),
      api,
      token: async () => token,
      now: () => now,
      openItems: () => (current ? [current] : []),
      find: (id) => (current?.id === id ? current : undefined),
      offer: (item) =>
        approvalOffer(item, { planningRun: () => planRun, decideBudget, decidePlanning }),
    });
  }

  async function pair() {
    const { url } = await telegram.beginPairing();
    const code = new URL(url).searchParams.get("start");
    if (!code) throw new Error("Missing pairing code");
    remote.push(textUpdate(20, `/start ${code}`));
    await telegram.pump();
  }

  function button(index = 0): string {
    const code = api.send.mock.calls.at(-1)?.[3][index]?.callback_data;
    if (!code) throw new Error("Expected a signed button");
    return code;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    api.updates.mockImplementation(async () => remote.splice(0));
    api.answer.mockImplementation(async () => {});
    dir = mkdtempSync(join(tmpdir(), "rishi-telegram-"));
    now = Date.parse(stamp);
    token = BOT;
    current = budget;
    planRun = undefined;
    remote = [];
    telegram = load();
  });

  afterEach(async () => {
    await telegram.stop();
    removeTree(dir);
  });

  it("accepts a private one-time pairing, sends only report fields, and persists a single-use decision", async () => {
    const { url } = await telegram.beginPairing();
    const code = new URL(url).searchParams.get("start");
    remote.push(textUpdate(18, `/start ${code}`, OWNER, "group"), textUpdate(19, "/start invalid"));
    await telegram.pump();
    expect(await telegram.status()).toMatchObject({ state: "pairing" });
    expect(api.send).not.toHaveBeenCalled();

    remote.push(textUpdate(20, `/start ${code}`));
    await telegram.pump();
    expect(await telegram.status()).toEqual({ state: "connected" });
    const summary = api.send.mock.calls[0]?.[2];
    expect(summary).toContain("$12.50 spent of $10.00.");
    expect(summary).not.toMatch(/Hidden|private/);
    const state = readFileSync(join(dir, "telegram-approvals.json"), "utf8");
    expect(state).not.toContain(BOT);
    if (code) expect(state).not.toContain(code);
    const allow = button(0);
    const keep = button(1);
    expect(Buffer.byteLength(allow)).toBeLessThanOrEqual(64);

    remote.push(tap(21, allow, OWNER + 1), tap(22, allow, OWNER, "group"));
    await telegram.pump();
    expect(decideBudget).not.toHaveBeenCalled();
    expect(api.answer).not.toHaveBeenCalled();

    remote.push(tap(23, allow));
    await telegram.pump();
    expect(decideBudget).toHaveBeenCalledExactlyOnceWith(budget, { decision: "allow" });
    expect(api.answer.mock.calls.at(-1)?.[2]).toBe("Decision recorded.");

    telegram = load();
    remote.push(tap(24, keep), tap(25, allow));
    await telegram.pump();
    expect(decideBudget).toHaveBeenCalledOnce();
    expect(api.updates.mock.calls.at(-1)?.[1]).toBe(24);
    expect(api.answer.mock.calls.at(-1)?.[2]).toMatch(/no longer available/);
    expect(api.send).toHaveBeenCalledOnce();
  });

  it("refuses forged, expired, superseded and disconnected approvals", async () => {
    await pair();
    const initial = button();
    const changed = initial.replace(".a.", ".k.");
    remote.push(tap(21, changed));
    await telegram.pump();
    expect(decideBudget).not.toHaveBeenCalled();

    if (!budget.budget) throw new Error("Expected budget stop metadata");
    current = { ...budget, budget: { ...budget.budget, episodeId: "episode-two" } };
    remote.push(tap(22, initial));
    await telegram.pump();
    expect(decideBudget).not.toHaveBeenCalled();
    const next = button();
    expect(next).not.toBe(initial);

    now += 11 * 60_000;
    remote.push(tap(23, next));
    await telegram.pump();
    expect(api.answer.mock.calls.at(-1)?.[2]).toMatch(/no longer available/);
    expect(api.send).toHaveBeenCalledTimes(2);
    expect(decideBudget).not.toHaveBeenCalled();

    telegram.disconnect();
    remote.push(tap(24, next));
    await telegram.pump();
    expect(await telegram.status()).toEqual({ state: "disconnected" });
    expect(decideBudget).not.toHaveBeenCalled();
  });

  it("does not repost the same revision after an uncertain send and restart", async () => {
    api.send.mockRejectedValueOnce(new Error("Reply lost"));
    await pair();
    expect(await telegram.status()).toMatchObject({ state: "connected", error: "unavailable" });
    expect(api.send).toHaveBeenCalledOnce();
    telegram = load();
    await telegram.pump();
    expect(api.send).toHaveBeenCalledOnce();
    expect(decideBudget).not.toHaveBeenCalled();
  });

  it("moves past a tap Telegram no longer takes an answer for", async () => {
    await pair();
    const stale = tap(30, button());
    // Like Telegram: an update comes back until a poll asks for the ones after it.
    api.updates.mockImplementation(async (_token, offset) => (offset === 31 ? [] : [stale]));
    api.answer.mockRejectedValue(new TelegramUnavailable());
    await telegram.pump();
    expect(decideBudget).toHaveBeenCalledOnce();

    current = { ...budget, id: "another-item" };
    await telegram.pump();
    await telegram.pump();
    expect(api.answer).toHaveBeenCalledOnce();
    expect(api.send).toHaveBeenCalledTimes(2);
    expect(await telegram.status()).toEqual({ state: "connected" });
  });

  it("drops a stale update cursor after an idle week and revokes a changed bot key", async () => {
    await pair();
    now += 7 * 24 * 60 * 60_000;
    await telegram.pump();
    expect(api.updates.mock.calls.at(-1)?.[1]).toBeUndefined();
    token = "5678:abcdefghijklmnopqrstuvwxyz123456789";
    const seen = api.updates.mock.calls.length;
    await telegram.pump();
    expect(await telegram.status()).toEqual({ state: "disconnected" });
    expect(api.updates).toHaveBeenCalledTimes(seen);
  });

  it("sends a planning estimate and approves only its exact current report and amount", async () => {
    const runId = "private-run";
    current = {
      ...budget,
      id: planningApprovalInboxId(runId),
      kind: "planning_approval",
      requestId: planningApprovalRevisionKey(1, 2),
      budget: undefined,
    };
    const plan = { planVersion: 1, goal: "private goal", tasks: [{ title: "private code" }] };
    const estimate = {
      planVersion: 1,
      estimateVersion: 2,
      requestedCapUsd: 18,
      estimatedRangeUsd: { low: 5, high: 16 },
    };
    planRun = {
      id: runId,
      status: "awaiting_approval",
      projectId: budget.projectId,
      reports: [
        { kind: "plan", report: plan },
        { kind: "estimate", report: estimate },
      ],
    } as unknown as PlanningRun;
    await pair();
    const old = button();
    const summary = api.send.mock.calls[0]?.[2];
    expect(summary).toContain("Plan v1 · Estimate v2 · 1 task.");
    expect(summary).toContain("Cap $18.00.");
    expect(summary).not.toMatch(/private|Hidden/);

    current = { ...current, requestId: planningApprovalRevisionKey(1, 3) };
    planRun.reports = [
      { kind: "plan", report: plan },
      { kind: "estimate", report: { ...estimate, estimateVersion: 3 } },
    ] as unknown as PlanningRun["reports"];
    remote.push(tap(21, old));
    await telegram.pump();
    expect(decidePlanning).not.toHaveBeenCalled();

    remote.push(tap(22, button()));
    await telegram.pump();
    expect(decidePlanning).toHaveBeenCalledExactlyOnceWith(runId, {
      action: "approve",
      planVersion: 1,
      estimateVersion: 3,
      approvedCapUsd: 18,
    });
  });
});
