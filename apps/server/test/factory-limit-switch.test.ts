import {
  type AgentEvent,
  agentEventToNewEvent,
  type ErrorInfo,
  FactoryItem,
} from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

let env: FactoryEnv;
afterEach(() => env?.close());
const { item, tick, later, enable, backlogItem, verifying, review } = factorySteps(() => env);

const MIN = 60_000;
const HOUR = 60 * MIN;
const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
let turn = 0;

function turnFails(sessionId: string, error: ErrorInfo): void {
  const threadId = `t-${sessionId.slice(0, 8)}`;
  const turnId = `u${++turn}`;
  const events: AgentEvent[] = [
    { type: "thread.started", thread: { id: threadId } } as AgentEvent,
    { type: "turn.started", threadId, turnId },
    { type: "turn.failed", threadId, turnId, error },
  ];
  env.store.append(events.map((e) => agentEventToNewEvent(sessionId, e)));
  expect(env.repo.get(sessionId).status).toBe("idle");
}

const limit = (retryAt?: string): ErrorInfo => ({
  message: "Usage limit reached",
  kind: "usage_limit",
  ...(retryAt ? { retryAt } : {}),
});

async function building(title = "Add feature", issue = 163): Promise<FactoryItem> {
  const { id } = backlogItem(title, issue);
  await tick();
  expect(item(id).stage).toBe("building");
  return item(id);
}

const switchInbox = (id: string) =>
  env.inbox
    .list({ projectId: env.project.id })
    .filter((x) => x.id.startsWith(`inbox:factory-switch:${id}:`));

describe("factory provider switching at a usage limit (#163)", () => {
  it("switches a builder on a far reset, stops the old session, preserves worktree/branch/nudges, and posts one inbox notice", async () => {
    env = createFactoryEnv({ providers: ["claude", "codex"] });
    enable("software_factory", { tuning: { builderProvider: "claude" } });
    const started = await building();
    const oldId = started.builderSessionId as string;
    const oldWorktree = env.repo.get(oldId).worktreePath;
    const oldBranch = env.repo.get(oldId).branch;
    env.queueWhenBusy = true;
    env.queued.push({ sessionId: oldId, text: "Queued factory instruction", from: "factory" });

    turnFails(oldId, limit(inMs(2 * HOUR)));
    await tick();

    const after = item(started.id);
    expect(FactoryItem.parse(after).pendingSwitch).toBeNull();
    expect(after.builderSessionId).not.toBe(oldId);
    expect(after.builderProvider).toBe("codex");
    expect(env.stopped).toContain(oldId);
    expect(env.repo.get(oldId).status).toBe("stopped");
    expect(env.repo.get(oldId).worktreePath).toBeNull();
    expect(env.repo.get(after.builderSessionId as string).worktreePath).toBe(oldWorktree);
    expect(env.repo.get(after.builderSessionId as string).branch).toBe(oldBranch);
    expect(after.sessionIds).toContain(oldId);
    expect(env.archived).toContain(oldId);
    expect(after.nudges.limit_switch_1).toBeTruthy();
    expect(after.nudges.limit_switch_skip_claude).toBeTruthy();
    expect(after.note).toMatch(/Switched builder from claude to codex/);
    expect(switchInbox(started.id)).toHaveLength(1);
    const brief = env.messages.find((m) => m.sessionId === after.builderSessionId)?.text ?? "";
    expect(brief).toContain("Queued factory instruction");

    // Advancing past the old reset never wakes or restores the old session.
    later(3 * HOUR);
    await tick();
    expect(item(started.id).builderSessionId).toBe(after.builderSessionId);
    expect(switchInbox(started.id)).toHaveLength(1);
  });

  it("waits on a near reset within switchProviderWaitMin", async () => {
    env = createFactoryEnv({ providers: ["claude", "codex"] });
    enable("software_factory", {
      tuning: { builderProvider: "claude", switchProviderWaitMin: 30 },
    });
    const started = await building();
    const oldId = started.builderSessionId as string;

    turnFails(oldId, limit(inMs(20 * MIN)));
    await tick();

    expect(item(started.id).builderSessionId).toBe(oldId);
    expect(item(started.id).note).toMatch(/usage limit/);
    expect(env.stopped).not.toContain(oldId);
    expect(switchInbox(started.id)).toHaveLength(0);
  });

  it("waits when switchProviderOnLimit is off", async () => {
    env = createFactoryEnv({ providers: ["claude", "codex"] });
    enable("software_factory", {
      tuning: { builderProvider: "claude", switchProviderOnLimit: false },
    });
    const started = await building();
    const oldId = started.builderSessionId as string;

    turnFails(oldId, limit(inMs(3 * HOUR)));
    await tick();

    expect(item(started.id).builderSessionId).toBe(oldId);
    expect(env.stopped).not.toContain(oldId);
    expect(switchInbox(started.id)).toHaveLength(0);
  });

  it("preserves an open PR, attempts, and cumulative itemBudgetSince during a revise round", async () => {
    env = createFactoryEnv({ providers: ["claude", "codex"] });
    enable("software_factory", { tuning: { builderProvider: "claude" } });
    const { id, builder, pr } = await verifying();
    const budgetSince = item(id).itemBudgetSince;
    env.spendOn(builder, 1.5);
    review(id, {
      verdict: "request_changes",
      summary: "Needs test",
      criteria: [{ criterion: "Counter increments", met: false }],
      vision: { aligned: true },
      tests: { adequate: true },
      security: { concerns: [] },
    });
    await tick();
    expect(item(id)).toMatchObject({ stage: "building", attempts: 1 });
    later(1_000);
    turnFails(builder, limit(inMs(2 * HOUR)));
    later(1_000);
    await tick();

    const after = item(id);
    expect(after.builderSessionId).not.toBe(builder);
    expect(after.pr?.number).toBe(pr.ref.number);
    expect(after.attempts).toBe(1);
    expect(after.itemBudgetSince).toBe(budgetSince);
    expect(after.sessionIds).toContain(builder);
    expect(after.sessionIds).toContain(after.builderSessionId as string);
    const brief = env.messages.find((m) => m.sessionId === after.builderSessionId)?.text ?? "";
    expect(brief).toContain("Do NOT open a new pull request");
    expect(brief).toContain(`#${pr.ref.number}`);
  });

  it("preserves an approved spec without re-asking for approval", async () => {
    env = createFactoryEnv({ providers: ["claude", "codex"] });
    enable("software_factory", { tuning: { builderProvider: "claude" } });
    const started = await building();
    const oldId = started.builderSessionId as string;
    const earlier = new Date(Date.now() - 5_000).toISOString();
    env.factory.data.updateItem(started.id, (i) => ({
      ...i,
      type: "feature",
      investigation: {
        kind: "analysis",
        outcome: "implement",
        summary: "Add toggle",
        details: "Toggle under Agents",
        testPath: null,
        at: earlier,
      },
      specApproval: {
        state: "approved",
        requestedAt: earlier,
        decidedAt: earlier,
        by: "user",
        feedback: null,
        rounds: 0,
        sentAt: earlier,
      },
    }));
    later(2_000);
    turnFails(oldId, limit(inMs(2 * HOUR)));
    await tick();

    const after = item(started.id);
    expect(after.builderSessionId).not.toBe(oldId);
    expect(after.specApproval?.state).toBe("approved");
    const brief = env.messages.find((m) => m.sessionId === after.builderSessionId)?.text ?? "";
    expect(brief).toContain("already approved");
  });

  it("waits when no other provider is available and says why", async () => {
    env = createFactoryEnv({ providers: ["claude"] });
    enable("software_factory", { tuning: { builderProvider: "claude" } });
    const started = await building();
    const oldId = started.builderSessionId as string;

    turnFails(oldId, limit(inMs(2 * HOUR)));
    await tick();

    expect(item(started.id).builderSessionId).toBe(oldId);
    expect(item(started.id).note).toContain("no other eligible provider");
    expect(switchInbox(started.id)).toHaveLength(0);
  });

  it("never switches from a subscription provider to an api-billed provider", async () => {
    env = createFactoryEnv({ providers: ["claude", "codex"] });
    env.billing = { claude: "subscription", codex: "api" };
    enable("software_factory", { tuning: { builderProvider: "claude" } });
    const started = await building();
    const oldId = started.builderSessionId as string;

    turnFails(oldId, limit(inMs(2 * HOUR)));
    await tick();

    expect(item(started.id).builderSessionId).toBe(oldId);
    expect(item(started.id).note).toContain("bill by token");
    expect(switchInbox(started.id)).toHaveLength(0);
  });

  it("caps switches at two per item and never bounces back to a limited provider", async () => {
    env = createFactoryEnv({ providers: ["claude", "codex", "gemini"] });
    enable("software_factory", { tuning: { builderProvider: "claude" } });
    const started = await building();
    const s1 = started.builderSessionId as string;

    turnFails(s1, limit(inMs(4 * HOUR)));
    await tick();
    const s2 = item(started.id).builderSessionId as string;
    expect(s2).not.toBe(s1);
    expect(item(started.id).nudges.limit_switch_1).toBeTruthy();

    turnFails(s2, limit(inMs(4 * HOUR)));
    await tick();
    const s3 = item(started.id).builderSessionId as string;
    expect(s3).not.toBe(s2);
    expect(env.repo.get(s3).provider).not.toBe("claude");
    expect(item(started.id).nudges.limit_switch_2).toBeTruthy();

    turnFails(s3, limit(inMs(4 * HOUR)));
    await tick();
    expect(item(started.id).builderSessionId).toBe(s3);
    expect(item(started.id).note).toContain("already switched 2 times");
    expect(switchInbox(started.id)).toHaveLength(2);
  });

  it("recovers a mid-switch restart when newSessionId already exists without duplicating sessions or inbox items", async () => {
    env = createFactoryEnv({ providers: ["claude", "codex"] });
    enable("software_factory", { tuning: { builderProvider: "claude" } });
    const started = await building();
    const oldId = started.builderSessionId as string;
    const old = env.repo.get(oldId);
    env.repo.update(oldId, (s) => ({ ...s, status: "stopped" }));

    // Simulate a replacement session already created before the server restarted.
    const adopted = env.sessions.followups.factoryTakeover(oldId, {
      provider: "codex",
      brief: "resume",
      by: { parentSessionId: null, startedBy: old.startedBy },
    });
    const at = new Date().toISOString();
    env.factory.data.updateItem(started.id, (i) => ({
      ...i,
      pendingSwitch: {
        fromSessionId: oldId,
        fromProvider: "claude",
        toProvider: "codex",
        toModel: null,
        toModelFree: false,
        worktreePath: old.worktreePath as string,
        branch: old.branch,
        baseBranch: old.baseBranch,
        switchNumber: 1,
        reason: "claude is at its usage limit",
        startedAt: at,
        newSessionId: adopted.sessionId,
        queued: [{ text: "Keep going" }],
      },
    }));
    expect(FactoryItem.parse(item(started.id)).pendingSwitch?.newSessionId).toBe(adopted.sessionId);

    env.restart();
    await tick();
    await tick();

    const after = item(started.id);
    expect(after.pendingSwitch).toBeNull();
    expect(after.builderSessionId).toBe(adopted.sessionId);
    expect(env.repo.get(oldId).worktreePath).toBeNull();
    expect(switchInbox(started.id)).toHaveLength(1);
    expect(env.starts.filter((s) => s.workspace?.mode === "existing")).toHaveLength(1);
  });

  it("recovers a mid-switch restart after old stopped and before new was created", async () => {
    env = createFactoryEnv({ providers: ["claude", "codex"] });
    enable("software_factory", { tuning: { builderProvider: "claude" } });
    const started = await building();
    const oldId = started.builderSessionId as string;
    const old = env.repo.get(oldId);
    env.repo.update(oldId, (s) => ({ ...s, status: "stopped" }));
    const at = new Date().toISOString();
    env.factory.data.updateItem(started.id, (i) => ({
      ...i,
      pendingSwitch: {
        fromSessionId: oldId,
        fromProvider: "claude",
        toProvider: "codex",
        toModel: null,
        toModelFree: false,
        worktreePath: old.worktreePath as string,
        branch: old.branch,
        baseBranch: old.baseBranch,
        switchNumber: 1,
        reason: "claude is at its usage limit",
        startedAt: at,
        newSessionId: null,
        queued: [{ text: "Saved request across restart" }],
      },
    }));

    env.restart();
    await tick();

    const after = item(started.id);
    expect(after.pendingSwitch).toBeNull();
    expect(after.builderSessionId).not.toBe(oldId);
    expect(after.builderProvider).toBe("codex");
    const brief = env.messages.find((m) => m.sessionId === after.builderSessionId)?.text ?? "";
    expect(brief).toContain("Saved request across restart");
    expect(switchInbox(started.id)).toHaveLength(1);
  });

  it("replaces a reviewer at a far usage limit, keeps it off the builder's provider, and waits when setting is off or reset is near", async () => {
    env = createFactoryEnv({ providers: ["claude", "codex", "gemini"] });
    enable("software_factory", {
      tuning: { builderProvider: "claude", switchProviderWaitMin: 30 },
    });
    const { id } = await verifying();
    const reviewer = item(id).reviewerSessionId as string;
    const reviewerProvider = env.repo.get(reviewer).provider;

    // Near reset: waits.
    turnFails(reviewer, limit(inMs(10 * MIN)));
    await tick();
    expect(item(id).reviewerSessionId).toBe(reviewer);
    expect(switchInbox(id)).toHaveLength(0);

    // Far reset: switches to another provider, not the builder's (claude).
    later(1_000);
    turnFails(reviewer, limit(inMs(3 * HOUR)));
    await tick();
    expect(item(id).reviewerSessionId).toBeNull();
    expect(switchInbox(id)).toHaveLength(1);
    expect(switchInbox(id)[0]?.title).toMatch(/Switched reviewer/);

    // Next tick starts the fresh reviewer on gemini (neither claude nor codex).
    await tick();
    expect(item(id).reviewerSessionId).not.toBe(reviewer);
    expect(item(id).reviewerProvider).not.toBe("claude");
    expect(item(id).reviewerProvider).not.toBe(reviewerProvider);
    expect(item(id).reviewerProvider).toBe("gemini");
    expect(switchInbox(id)).toHaveLength(1);
  });

  it("respects model profile, budgets, and aborts cleanly if stopping the old session fails", async () => {
    env = createFactoryEnv({ providers: ["claude", "codex"] });
    enable("software_factory", { tuning: { builderProvider: "claude" } });
    const started = await building();
    const oldId = started.builderSessionId as string;

    // Model profile blocks codex: wait and say why.
    const origModel = env.sessions.followups.modelAllowed;
    env.sessions.followups.modelAllowed = (p) => p !== "codex";
    turnFails(oldId, limit(inMs(2 * HOUR)));
    await tick();
    expect(item(started.id).builderSessionId).toBe(oldId);
    expect(item(started.id).note).toContain("model profile");
    env.sessions.followups.modelAllowed = origModel;

    // Budget blocks codex: wait and say why.
    const origBudget = env.sessions.followups.budgetBlocked;
    env.sessions.followups.budgetBlocked = (_proj, p) => p === "codex";
    await tick();
    expect(item(started.id).builderSessionId).toBe(oldId);
    expect(item(started.id).note).toContain("budgets");
    env.sessions.followups.budgetBlocked = origBudget;

    // Stop fails: abort switch cleanly and keep waiting on the old session.
    const origStop = env.sessions.stopKeepingQueue;
    env.sessions.stopKeepingQueue = async () => {
      throw new Error("stop timed out");
    };
    await tick();
    expect(item(started.id).builderSessionId).toBe(oldId);
    expect(item(started.id).pendingSwitch).toBeNull();
    expect(item(started.id).note).toContain("could not stop");
    env.sessions.stopKeepingQueue = origStop;
  });

  it("switches a builder whose Antigravity CLI quota notice reports a far usage_limit with retryAt (#176)", async () => {
    env = createFactoryEnv({ providers: ["antigravity", "codex"] });
    enable("software_factory", { tuning: { builderProvider: "antigravity" } });
    const started = await building("Handle quota notice", 176);
    const oldId = started.builderSessionId as string;

    turnFails(oldId, {
      code: "usage_limit",
      kind: "usage_limit",
      retryable: true,
      message:
        "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h36m58s.",
      retryAt: inMs((3600 + 36 * 60 + 58) * 1000),
    });
    await tick();

    const after = item(started.id);
    expect(FactoryItem.parse(after).pendingSwitch).toBeNull();
    expect(after.builderSessionId).not.toBe(oldId);
    expect(after.builderProvider).toBe("codex");
    expect(env.stopped).toContain(oldId);
    expect(env.repo.get(oldId).status).toBe("stopped");
    expect(after.nudges.limit_switch_1).toBeTruthy();
    expect(after.nudges.limit_switch_skip_antigravity).toBeTruthy();
    expect(after.note).toMatch(/Switched builder from antigravity to codex/);
    expect(switchInbox(started.id)).toHaveLength(1);
  });
});
