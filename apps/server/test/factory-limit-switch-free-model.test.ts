import {
  type AgentEvent,
  agentEventToNewEvent,
  type ErrorInfo,
  type FactoryItem,
  type ModelInfo,
} from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  billingAllowed,
  resolveSwitchTargetModel,
} from "../src/services/factory/limit-switch-rules";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

let env: FactoryEnv;
afterEach(() => env?.close());
const { item, tick, later, enable, backlogItem, verifying } = factorySteps(() => env);

const MIN = 60_000;
const HOUR = 60 * MIN;
const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
let turn = 0;

function turnFails(sessionId: string, error: ErrorInfo): void {
  const threadId = `t-${sessionId.slice(0, 8)}`;
  const turnId = `fm${++turn}`;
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

const model = (over: Partial<ModelInfo> & Pick<ModelInfo, "id">): ModelInfo => ({
  label: over.id,
  efforts: [],
  ...over,
});

const switchInbox = (id: string) =>
  env.inbox
    .list({ projectId: env.project.id })
    .filter((x) => x.id.startsWith(`inbox:factory-switch:${id}:`));

async function building(title = "Add feature", issue = 218): Promise<FactoryItem> {
  const { id } = backlogItem(title, issue);
  await tick();
  expect(item(id).stage).toBe("building");
  return item(id);
}

describe("billingAllowed and resolveSwitchTargetModel (#218)", () => {
  it("allows subscription -> unknown only with cost free and refuses api even when free", () => {
    expect(billingAllowed("subscription", "subscription")).toBe(true);
    expect(billingAllowed("subscription", "unknown", "free")).toBe(true);
    expect(billingAllowed("subscription", undefined, "free")).toBe(true);
    expect(billingAllowed("subscription", "unknown", "paid")).toBe(false);
    expect(billingAllowed("subscription", "unknown", undefined)).toBe(false);
    expect(billingAllowed("subscription", "api", "free")).toBe(false);
    expect(billingAllowed("unknown", "api", "free")).toBe(false);
    expect(billingAllowed("unknown", "unknown", undefined)).toBe(true);
    expect(billingAllowed("unknown", "subscription")).toBe(true);
    expect(billingAllowed("api", "api", "paid")).toBe(true);
    expect(billingAllowed(undefined, undefined)).toBe(true);
  });

  it("resolves the role model when on that provider, else the concrete default, never scanning", () => {
    const models = [
      model({ id: "gw/free-other", cost: "free" }),
      model({ id: "gw/paid-default", cost: "paid", isDefault: true }),
      model({ id: "gw/free-role", cost: "free" }),
    ];
    expect(resolveSwitchTargetModel(models, { provider: "auto", model: null }, "opencode")).toEqual(
      { model: "gw/paid-default", cost: "paid" },
    );
    expect(
      resolveSwitchTargetModel(models, { provider: "opencode", model: "gw/free-role" }, "opencode"),
    ).toEqual({ model: "gw/free-role", cost: "free" });
    expect(
      resolveSwitchTargetModel(
        [model({ id: "default", resolvedId: "gw/free-resolved", cost: "free", isDefault: true })],
        { provider: "auto", model: null },
        "opencode",
      ),
    ).toEqual({ model: "gw/free-resolved", cost: "free" });
    expect(
      resolveSwitchTargetModel(
        [model({ id: "default", cost: "free", isDefault: true })],
        { provider: "auto", model: null },
        "opencode",
      ),
    ).toEqual({ model: null, cost: undefined });
    expect(
      resolveSwitchTargetModel(
        [model({ id: "gw/free-other", cost: "free" })],
        { provider: "auto", model: null },
        "opencode",
      ),
    ).toEqual({ model: null, cost: undefined });
    expect(
      resolveSwitchTargetModel(models, { provider: "opencode", model: "gw/missing" }, "opencode"),
    ).toEqual({ model: "gw/missing", cost: undefined });
  });
});

describe("factory limit switch to free models (#218)", () => {
  it("switches from a subscription to OpenCode with a free default model, pins it, preserves state, and notes model as free", async () => {
    env = createFactoryEnv({ providers: ["antigravity", "opencode"] });
    env.billing = { antigravity: "subscription", opencode: "unknown" };
    env.models = {
      opencode: [
        model({ id: "gw/paid-model", cost: "paid" }),
        model({ id: "gw/free-coder", cost: "free", isDefault: true }),
      ],
    };
    enable("software_factory", { tuning: { builderProvider: "antigravity" } });
    const started = await building("Free takeover", 218);
    const oldId = started.builderSessionId as string;
    const oldWorktree = env.repo.get(oldId).worktreePath;
    const oldBranch = env.repo.get(oldId).branch;
    const pr = { number: 222, url: "https://github.com/acme/app/pull/222", state: "open" as const };
    const earlier = new Date(Date.now() - 5_000).toISOString();
    env.repo.update(oldId, (s) => ({ ...s, pr }));
    env.factory.data.updateItem(started.id, (i) => ({
      ...i,
      pr,
      attempts: 1,
      nudges: { ...i.nudges, fix_1: earlier },
    }));
    env.queueWhenBusy = true;
    env.queued.push({ sessionId: oldId, text: "Finish edge case", from: "factory" });

    later(1_000);
    turnFails(oldId, limit(inMs(2 * HOUR)));
    later(1_000);
    await tick();

    const after = item(started.id);
    expect(after.pendingSwitch).toBeNull();
    expect(after.builderProvider).toBe("opencode");
    expect(after.builderSessionId).not.toBe(oldId);
    const nextSession = env.repo.get(after.builderSessionId as string);
    expect(nextSession.model).toBe("gw/free-coder");
    expect(nextSession.worktreePath).toBe(oldWorktree);
    expect(nextSession.branch).toBe(oldBranch);
    expect(nextSession.pr).toEqual(pr);
    expect(env.repo.get(oldId).worktreePath).toBeNull();
    expect(after.note).toContain("gw/free-coder");
    expect(after.note).toContain("free");
    const notice = switchInbox(started.id)[0];
    expect(notice?.title).toContain("gw/free-coder");
    expect(notice?.title).toContain("free");
    expect(notice?.body).toContain("gw/free-coder");
    expect(notice?.body).toContain("free");
    const brief = env.messages.find((m) => m.sessionId === after.builderSessionId)?.text ?? "";
    expect(brief).toContain("Finish edge case");
    expect(brief).toContain("Do NOT open a new pull request");
  });

  it("refuses OpenCode when its default model is paid or unknown-cost, even if another model is free", async () => {
    env = createFactoryEnv({ providers: ["antigravity", "opencode"] });
    env.billing = { antigravity: "subscription", opencode: "unknown" };
    env.models = {
      opencode: [
        model({ id: "gw/free-unused", cost: "free" }),
        model({ id: "gw/paid-default", cost: "paid", isDefault: true }),
      ],
    };
    enable("software_factory", { tuning: { builderProvider: "antigravity" } });
    const started = await building();
    const oldId = started.builderSessionId as string;

    turnFails(oldId, limit(inMs(2 * HOUR)));
    await tick();
    expect(item(started.id).builderSessionId).toBe(oldId);
    expect(item(started.id).note).toContain("free model");
    expect(switchInbox(started.id)).toHaveLength(0);

    // Unknown cost on default model: still refused.
    env.models.opencode = [
      model({ id: "gw/free-unused", cost: "free" }),
      model({ id: "gw/unknown-default", isDefault: true }),
    ];
    await tick();
    expect(item(started.id).builderSessionId).toBe(oldId);
    expect(switchInbox(started.id)).toHaveLength(0);
  });

  it("refuses OpenCode when the agent role pins a paid model even if OpenCode's default is free", async () => {
    env = createFactoryEnv({ providers: ["antigravity", "opencode"] });
    env.billing = { antigravity: "subscription", opencode: "unknown" };
    env.models = {
      opencode: [
        model({ id: "gw/free-default", cost: "free", isDefault: true }),
        model({ id: "gw/paid-role", cost: "paid" }),
      ],
    };
    env.settings.update({
      providers: {
        ...env.settings.get().providers,
        agent: { provider: "opencode", model: "gw/paid-role", effort: null, followNewest: false },
      },
    });
    enable("software_factory", { tuning: { builderProvider: "antigravity" } });
    const started = await building();
    const oldId = started.builderSessionId as string;

    turnFails(oldId, limit(inMs(2 * HOUR)));
    await tick();
    expect(item(started.id).builderSessionId).toBe(oldId);
    expect(item(started.id).note).toContain("free model");
    expect(switchInbox(started.id)).toHaveLength(0);
  });

  it("refuses api-billed providers even when their target model is reported free", async () => {
    env = createFactoryEnv({ providers: ["antigravity", "opencode"] });
    env.billing = { antigravity: "subscription", opencode: "api" };
    env.models = {
      opencode: [model({ id: "gw/free-coder", cost: "free", isDefault: true })],
    };
    enable("software_factory", { tuning: { builderProvider: "antigravity" } });
    const started = await building();
    const oldId = started.builderSessionId as string;

    turnFails(oldId, limit(inMs(2 * HOUR)));
    await tick();
    expect(item(started.id).builderSessionId).toBe(oldId);
    expect(item(started.id).note).toContain("bill by token");

    // From unknown billing, api stays refused too.
    env.billing = { antigravity: "unknown", opencode: "api" };
    await tick();
    expect(item(started.id).builderSessionId).toBe(oldId);
    expect(item(started.id).note).toContain("bill by token");
    expect(switchInbox(started.id)).toHaveLength(0);
  });

  it("checks the free model again at start and waits without failing when none remains", async () => {
    env = createFactoryEnv({ providers: ["antigravity", "opencode"] });
    env.billing = { antigravity: "subscription", opencode: "unknown" };
    env.models = {
      opencode: [model({ id: "gw/free-coder", cost: "free", isDefault: true })],
    };
    enable("software_factory", { tuning: { builderProvider: "antigravity" } });
    const started = await building();
    const oldId = started.builderSessionId as string;

    // Flip the model to paid right while stopping the old builder session.
    const origStop = env.sessions.stopKeepingQueue;
    env.sessions.stopKeepingQueue = async (sessionId) => {
      const taken = await origStop(sessionId);
      env.models.opencode = [model({ id: "gw/free-coder", cost: "paid", isDefault: true })];
      return taken;
    };

    turnFails(oldId, limit(inMs(2 * HOUR)));
    await tick();

    // Must not start OpenCode on the paid model, and must keep waiting without failing.
    expect(env.starts.filter((s) => s.provider === "opencode")).toHaveLength(0);
    expect(item(started.id).stage).toBe("building");
    expect(item(started.id).builderSessionId).toBe(oldId);
    expect(item(started.id).pendingSwitch).not.toBeNull();
    expect(item(started.id).pendingSwitch?.newSessionId).toBeNull();
    expect(item(started.id).note).toContain("no longer free");

    // Next tick while still paid: keeps waiting, does NOT fail as "stopped without a pull request".
    await tick();
    expect(item(started.id).stage).toBe("building");
    expect(item(started.id).pendingSwitch).not.toBeNull();
    expect(env.starts.filter((s) => s.provider === "opencode")).toHaveLength(0);

    // Model becomes free again: recovery completes the switch on that exact model.
    env.models.opencode = [model({ id: "gw/free-coder", cost: "free", isDefault: true })];
    await tick();
    const after = item(started.id);
    expect(after.pendingSwitch).toBeNull();
    expect(after.builderProvider).toBe("opencode");
    expect(env.repo.get(after.builderSessionId as string).model).toBe("gw/free-coder");
    expect(switchInbox(started.id)).toHaveLength(1);
  });

  it("falls back to the next eligible provider when a free model disappears before start", async () => {
    env = createFactoryEnv({ providers: ["antigravity", "opencode", "codex"] });
    env.billing = { antigravity: "subscription", opencode: "unknown", codex: "subscription" };
    env.models = {
      opencode: [model({ id: "gw/free-coder", cost: "free", isDefault: true })],
    };
    env.settings.update({
      providers: {
        ...env.settings.get().providers,
        agent: { provider: "opencode", model: "gw/free-coder", effort: null, followNewest: false },
      },
    });
    enable("software_factory", { tuning: { builderProvider: "antigravity" } });
    const started = await building();
    const oldId = started.builderSessionId as string;

    const origStop = env.sessions.stopKeepingQueue;
    env.sessions.stopKeepingQueue = async (sessionId) => {
      const taken = await origStop(sessionId);
      // gw/free-coder disappears; another free model is present but must NOT be chosen.
      env.models.opencode = [model({ id: "gw/other-free", cost: "free", isDefault: true })];
      return taken;
    };

    turnFails(oldId, limit(inMs(2 * HOUR)));
    await tick();

    const after = item(started.id);
    expect(after.pendingSwitch).toBeNull();
    expect(after.builderProvider).toBe("codex");
    expect(env.starts.filter((s) => s.provider === "opencode")).toHaveLength(0);
    expect(after.note).toMatch(/Switched builder from antigravity to codex/);
    expect(after.note).not.toContain("free");
  });

  it("orders role default OpenCode (free) ahead of other subscriptions, and respects another role default", async () => {
    // 1) Agent role on OpenCode with a free model -> OpenCode wins over codex.
    env = createFactoryEnv({ providers: ["antigravity", "codex", "opencode"] });
    env.billing = { antigravity: "subscription", codex: "subscription", opencode: "unknown" };
    env.models = {
      opencode: [model({ id: "gw/free-coder", cost: "free", isDefault: true })],
    };
    env.settings.update({
      providers: {
        ...env.settings.get().providers,
        agent: { provider: "opencode", model: "gw/free-coder", effort: null, followNewest: false },
      },
    });
    enable("software_factory", { tuning: { builderProvider: "antigravity" } });
    const first = await building("Role on opencode", 219);
    turnFails(first.builderSessionId as string, limit(inMs(2 * HOUR)));
    await tick();
    expect(item(first.id).builderProvider).toBe("opencode");
    expect(env.repo.get(item(first.id).builderSessionId as string).model).toBe("gw/free-coder");
    await env.close();

    // 2) Agent role on codex -> codex wins over OpenCode (free).
    env = createFactoryEnv({ providers: ["antigravity", "opencode", "codex"] });
    env.billing = { antigravity: "subscription", opencode: "unknown", codex: "subscription" };
    env.models = {
      opencode: [model({ id: "gw/free-coder", cost: "free", isDefault: true })],
    };
    env.settings.update({
      providers: {
        ...env.settings.get().providers,
        agent: { provider: "codex", model: null, effort: null, followNewest: false },
      },
    });
    enable("software_factory", { tuning: { builderProvider: "antigravity" } });
    const second = await building("Role on codex", 220);
    turnFails(second.builderSessionId as string, limit(inMs(2 * HOUR)));
    await tick();
    expect(item(second.id).builderProvider).toBe("codex");
  });

  it("checks model profile and budget with the resolved free model id", async () => {
    env = createFactoryEnv({ providers: ["antigravity", "opencode"] });
    env.billing = { antigravity: "subscription", opencode: "unknown" };
    env.models = {
      opencode: [model({ id: "gw/free-coder", cost: "free", isDefault: true })],
    };
    enable("software_factory", { tuning: { builderProvider: "antigravity" } });
    const started = await building();
    const oldId = started.builderSessionId as string;

    const checkedModels: Array<{ provider: string; model: string | null }> = [];
    env.sessions.followups.modelAllowed = (provider, m) => {
      checkedModels.push({ provider, model: m ?? null });
      return m !== "gw/free-coder";
    };
    turnFails(oldId, limit(inMs(2 * HOUR)));
    await tick();
    expect(checkedModels).toContainEqual({ provider: "opencode", model: "gw/free-coder" });
    expect(item(started.id).builderSessionId).toBe(oldId);
    expect(item(started.id).note).toContain("model profile");
  });

  it("switches away from OpenCode when OpenCode hits its own usage limit", async () => {
    env = createFactoryEnv({ providers: ["antigravity", "opencode", "codex"] });
    env.billing = { antigravity: "subscription", opencode: "unknown", codex: "subscription" };
    env.models = {
      opencode: [model({ id: "gw/free-coder", cost: "free", isDefault: true })],
    };
    env.settings.update({
      providers: {
        ...env.settings.get().providers,
        agent: { provider: "opencode", model: "gw/free-coder", effort: null, followNewest: false },
      },
    });
    enable("software_factory", { tuning: { builderProvider: "antigravity" } });
    const started = await building();
    const s1 = started.builderSessionId as string;

    turnFails(s1, limit(inMs(4 * HOUR)));
    await tick();
    const s2 = item(started.id).builderSessionId as string;
    expect(item(started.id).builderProvider).toBe("opencode");

    turnFails(s2, limit(inMs(4 * HOUR)));
    await tick();
    const s3 = item(started.id).builderSessionId as string;
    expect(s3).not.toBe(s2);
    expect(item(started.id).builderProvider).toBe("codex");
    expect(item(started.id).nudges.limit_switch_skip_opencode).toBeTruthy();
    expect(switchInbox(started.id)).toHaveLength(2);
  });

  it("switches a reviewer to OpenCode on a free model, pins it on tick 2, and names it in note/inbox", async () => {
    env = createFactoryEnv({ providers: ["claude", "codex", "opencode"] });
    env.billing = { claude: "subscription", codex: "subscription", opencode: "unknown" };
    env.models = {
      opencode: [
        model({ id: "gw/paid-reviewer", cost: "paid" }),
        model({ id: "gw/free-reviewer", cost: "free", isDefault: true }),
      ],
    };
    enable("software_factory", {
      tuning: { builderProvider: "claude", reviewerProvider: "auto" },
    });
    const { id } = await verifying();
    const reviewer = item(id).reviewerSessionId as string;
    expect(env.repo.get(reviewer).provider).toBe("codex");

    turnFails(reviewer, limit(inMs(3 * HOUR)));
    await tick();

    const mid = item(id);
    expect(mid.reviewerSessionId).toBeNull();
    expect(mid.pendingReviewerSwitch).toEqual({
      fromProvider: "codex",
      provider: "opencode",
      model: "gw/free-reviewer",
      free: true,
    });
    expect(mid.note).toContain("gw/free-reviewer");
    expect(mid.note).toContain("free");
    expect(switchInbox(id)[0]?.title).toContain("gw/free-reviewer");
    expect(switchInbox(id)[0]?.title).toContain("free");

    // Tick 2 starts the reviewer on the exact pinned free model and clears pendingReviewerSwitch.
    await tick();
    const after = item(id);
    expect(after.pendingReviewerSwitch).toBeNull();
    expect(after.reviewerProvider).toBe("opencode");
    expect(env.repo.get(after.reviewerSessionId as string).model).toBe("gw/free-reviewer");
  });

  it("re-checks a reviewer's pinned free model on tick 2 and falls back (even on switch #2) or waits", async () => {
    env = createFactoryEnv({ providers: ["claude", "codex", "opencode", "gemini"] });
    env.billing = {
      claude: "subscription",
      codex: "subscription",
      opencode: "unknown",
      gemini: "subscription",
    };
    env.models = {
      opencode: [model({ id: "gw/free-reviewer", cost: "free", isDefault: true })],
    };
    enable("software_factory", {
      tuning: { builderProvider: "claude", reviewerProvider: "auto" },
    });
    const { id } = await verifying();
    const reviewer = item(id).reviewerSessionId as string;
    // Simulate this being the item's 2nd switch so fallback tests `ignoreCap`.
    env.factory.data.updateItem(id, (i) => ({
      ...i,
      nudges: { ...i.nudges, limit_switch_1: new Date(Date.now() - 5_000).toISOString() },
    }));

    turnFails(reviewer, limit(inMs(3 * HOUR)));
    await tick();
    expect(item(id).pendingReviewerSwitch?.provider).toBe("opencode");

    // Model stops being free before tick 2 starts the reviewer.
    env.models.opencode = [model({ id: "gw/free-reviewer", cost: "paid", isDefault: true })];
    later(1_000);
    await tick();

    const after = item(id);
    expect(after.pendingReviewerSwitch).toBeNull();
    expect(after.reviewerProvider).toBe("gemini");
    expect(env.starts.filter((s) => s.provider === "opencode")).toHaveLength(0);
    expect(after.reviewerNote).toContain("no longer free");
  });

  it("waits cleanly on tick 2 and tick 3 when a reviewer's free model disappears and no other provider is eligible", async () => {
    env = createFactoryEnv({ providers: ["claude", "codex", "opencode"] });
    env.billing = { claude: "subscription", codex: "subscription", opencode: "unknown" };
    env.models = {
      opencode: [model({ id: "gw/free-reviewer", cost: "free", isDefault: true })],
    };
    // Force cross-provider wait (reviewerFallback: "wait") so builder's provider claude is not used.
    enable("software_factory", {
      tuning: { builderProvider: "claude", reviewerProvider: "auto", reviewerFallback: "wait" },
    });
    const { id } = await verifying();
    const reviewer = item(id).reviewerSessionId as string;
    expect(env.repo.get(reviewer).provider).toBe("codex");

    turnFails(reviewer, limit(inMs(3 * HOUR)));
    await tick();
    expect(item(id).pendingReviewerSwitch?.provider).toBe("opencode");

    // Remove the model before tick 2 starts it.
    env.models.opencode = [model({ id: "gw/different-free", cost: "free", isDefault: true })];
    await tick();
    expect(item(id).reviewerSessionId).toBeNull();
    expect(item(id).pendingReviewerSwitch).not.toBeNull();
    expect(item(id).note).toContain("no longer listed");
    expect(env.starts.filter((s) => s.provider === "opencode")).toHaveLength(0);

    // Tick 3 must still wait rather than starting OpenCode on gw/different-free.
    await tick();
    expect(item(id).reviewerSessionId).toBeNull();
    expect(env.starts.filter((s) => s.provider === "opencode")).toHaveLength(0);
  });
});
