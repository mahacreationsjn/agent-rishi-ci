import {
  type AgentEvent,
  agentEventToNewEvent,
  type ErrorInfo,
  type FactoryItem,
} from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

// Three builders reached a free model's usage limit. Each would have carried on by itself after
// the reset, but the factory reminded them of their pull request at once: that cancelled the
// wait, failed at the limit again and used up the retries.

let env: FactoryEnv;
afterEach(() => env?.close());
const { item, tick, later, enable, backlogItem, openPr, verifying, review } = factorySteps(
  () => env,
);

const HOUR = 60 * 60_000;
const inAnHour = () => new Date(Date.now() + HOUR).toISOString();
const messagesTo = (id: string) => env.messages.filter((m) => m.sessionId === id).length;
let turn = 0;

/** The session's turn fails for a reason that passes: it stays idle until its automatic retry. */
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

const limit = (retryAt: string): ErrorInfo => ({ message: "Limit", kind: "usage_limit", retryAt });

async function building(title = "Add a counter", issue = 3): Promise<FactoryItem> {
  const { id } = backlogItem(title, issue);
  await tick();
  expect(item(id).stage).toBe("building");
  return item(id);
}

describe("a factory session that waits for its automatic retry", () => {
  it("is not reminded of its pull request, and the item says what it waits for", async () => {
    env = createFactoryEnv({ providers: ["claude", "codex"] });
    enable("software_factory", {
      tuning: { builderProvider: "claude", switchProviderOnLimit: false },
    });
    const { id, builderSessionId } = await building();
    const builder = builderSessionId as string;
    const before = messagesTo(builder);

    turnFails(builder, limit(inAnHour()));
    await tick();
    later(HOUR / 2);
    await tick();
    expect(messagesTo(builder)).toBe(before);
    expect(item(id)).toMatchObject({ stage: "building", builderSessionId: builder });
    expect(item(id).note).toMatch(/usage limit/);

    // It carries on after the reset and opens its pull request.
    await openPr(id);
    await tick();
    expect(item(id)).toMatchObject({ stage: "verifying", note: null });
  });

  it("keeps new work off a provider at its limit", async () => {
    env = createFactoryEnv({ providers: ["claude", "codex"] });
    enable("software_factory", { tuning: { builderProvider: "auto" } });
    const first = await building();
    const provider = env.repo.get(first.builderSessionId as string).provider;
    turnFails(first.builderSessionId as string, limit(inAnHour()));
    await tick();
    const second = await building("Add a timer", 4);
    expect(env.repo.get(second.builderSessionId as string).provider).not.toBe(provider);
  });

  it("doesn't take the old pull request for the fix a limit cut off", async () => {
    env = createFactoryEnv({ providers: ["claude"] });
    enable();
    const { id, builder } = await verifying();
    review(id, {
      verdict: "request_changes",
      summary: "Gaps",
      criteria: [{ criterion: "Counter increments", met: false }],
      vision: { aligned: true },
      tests: { adequate: true },
      security: { concerns: [] },
    });
    await tick();
    expect(item(id)).toMatchObject({ stage: "building", attempts: 1 });
    later(1_000);
    turnFails(builder, limit(inAnHour()));
    later(1_000);
    await tick();
    expect(item(id)).toMatchObject({ stage: "building", attempts: 1 });
  });

  /** A revise round whose builder waits for a reset an hour away. */
  async function revisingAtLimit() {
    const { id, builder, pr } = await verifying();
    review(id, {
      verdict: "request_changes",
      summary: "Gaps",
      criteria: [{ criterion: "Counter increments", met: false }],
      vision: { aligned: true },
      tests: { adequate: true },
      security: { concerns: [] },
    });
    await tick();
    later(1_000);
    turnFails(builder, limit(inAnHour()));
    later(1_000);
    await tick();
    expect(item(id)).toMatchObject({ stage: "building", attempts: 1 });
    expect(item(id).note).toMatch(/usage limit/);
    return { id, pr };
  }

  it("holds nothing up once its pull request was merged by a person", async () => {
    env = createFactoryEnv({ providers: ["claude", "codex"] });
    enable("software_factory", {
      tuning: { maxOpenPrs: 1, switchProviderOnLimit: false },
    });
    const { id, pr } = await revisingAtLimit();
    const next = backlogItem("Add a timer", 4).id;
    await tick();
    expect(item(next).stage).toBe("backlog");

    pr.ref = { ...pr.ref, state: "merged" };
    await tick();
    expect(item(id)).toMatchObject({ stage: "merged", note: "Merged on GitHub" });
    await tick();
    expect(item(next).stage).not.toBe("backlog");
  });

  it("is waited for as before while its pull request is open", async () => {
    env = createFactoryEnv({ providers: ["claude"] });
    enable();
    const { id } = await revisingAtLimit();
    later(HOUR / 2);
    await tick();
    expect(item(id)).toMatchObject({ stage: "building", attempts: 1 });
  });

  it("is not reminded of its review during a short outage", async () => {
    env = createFactoryEnv({ providers: ["claude", "codex"] });
    enable();
    const { id } = await verifying();
    const reviewer = item(id).reviewerSessionId as string;
    const before = messagesTo(reviewer);
    turnFails(reviewer, { message: "Overloaded", kind: "transient" });
    await tick();
    expect(messagesTo(reviewer)).toBe(before);
    expect(item(id).reviewerSessionId).toBe(reviewer);
  });

  it("waits instead of reminding a builder whose Antigravity CLI turn failed with usage_limit", async () => {
    env = createFactoryEnv({ providers: ["antigravity", "codex"] });
    enable("software_factory", {
      tuning: { builderProvider: "antigravity", switchProviderOnLimit: false },
    });
    const { id, builderSessionId } = await building();
    const builder = builderSessionId as string;
    const before = messagesTo(builder);

    turnFails(builder, {
      code: "usage_limit",
      kind: "usage_limit",
      retryable: true,
      message:
        "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h36m58s.",
      retryAt: new Date(Date.now() + (3600 + 36 * 60 + 58) * 1000).toISOString(),
    });
    await tick();
    later(HOUR / 2);
    await tick();
    expect(messagesTo(builder)).toBe(before);
    expect(item(id)).toMatchObject({ stage: "building", builderSessionId: builder });
    expect(item(id).note).toMatch(/usage limit/);
  });
});
