import type { ToolCallItem } from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { items } from "../src/db/schema";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { APPROVE, factorySteps } from "./support/factory-steps";

/**
 * An approval from a reviewer that never read the change (every command of its sandbox failed to
 * start) is no review: it isn't recorded, and it never merges anything.
 */

let env: FactoryEnv;
afterEach(() => env?.close());
const { item, tick, enable, verifying, review } = factorySteps(() => env);

type Call = Partial<ToolCallItem> & Record<string, unknown>;
let calls = 0;
/** A tool call of the item's reviewer, as its session stores it. */
function ran(id: string, call: Call, at = new Date().toISOString()) {
  const status = (call.status ?? "completed") as "completed" | "failed";
  const key = `call-${++calls}`;
  env.db.db
    .insert(items)
    .values({
      sessionId: item(id).reviewerSessionId as string,
      id: key,
      threadId: "t1",
      turnId: "turn1",
      position: calls,
      kind: "tool_call",
      status,
      data: {
        id: key,
        kind: "tool_call",
        toolName: "x",
        title: "x",
        input: {},
        ...call,
        status,
      } as never,
      createdAt: at,
      updatedAt: at,
    })
    .run();
}
const start = async () => {
  env = createFactoryEnv({ reviewersRead: false });
  await enable();
  return (await verifying("success")).id;
};

describe("an approval from a reviewer that read nothing", () => {
  it("isn't recorded and merges nothing, though CI is green", async () => {
    const id = await start();
    // What the reviewer of #196 did: its commands never started, its reports went through.
    ran(id, { toolKind: "command", command: "git diff", status: "failed", exitCode: -1 });
    ran(id, { toolKind: "mcp", server: "agent-rishi", tool: "report_progress" });
    ran(id, { toolKind: "command", command: "git diff", exitCode: 1 });
    const res = await review(id);
    expect(res.recorded).toBe(false);
    expect(res.message).toMatch(/hasn't read the change/);
    await tick();
    expect(item(id)).toMatchObject({ stage: "verifying", attempts: 0, review: null });
    expect(env.gh.merges).toHaveLength(0);
  });

  it("gets a fresh reviewer in a clean worktree the second time", async () => {
    const id = await start();
    const first = item(id).reviewerSessionId;
    await review(id);
    const res = await review(id);
    expect(res.recorded).toBe(false);
    expect(res.message).toMatch(/a fresh reviewer/);
    expect(item(id)).toMatchObject({
      stage: "failed",
      failureKind: "infrastructure",
      attempts: 0,
      review: null,
      reviewerSessionId: null,
    });
    expect(item(id).earlierSessionIds).toContain(first);
    expect(env.gh.merges).toHaveLength(0);
  });

  it("isn't kept on a failed item either", async () => {
    const id = await start();
    env.factory.data.updateItem(id, (i) => ({ ...i, stage: "failed" }));
    expect((await review(id)).recorded).toBe(false);
    expect(item(id).review).toBeNull();
  });

  it("doesn't count what was read before the pull request's current head", async () => {
    const id = await start();
    ran(id, { toolKind: "file_read", path: "a.ts" }, "2020-01-01T00:00:00.000Z");
    expect((await review(id)).recorded).toBe(false);
  });
});

describe("a reviewer that read the change", () => {
  it.each<[string, Call]>([
    ["ran a command", { toolKind: "command", command: "git diff", exitCode: 0 }],
    ["ran a command whose exit code isn't reported", { toolKind: "command", command: "git diff" }],
    ["read a file", { toolKind: "file_read", path: "src/counter.ts" }],
    ["searched the code", { toolKind: "search", query: "counter" }],
    ["read it through another tool server", { toolKind: "mcp", server: "github", tool: "diff" }],
  ])("is recorded and merges: it %s", async (_how, call) => {
    const id = await start();
    ran(id, call);
    expect((await review(id)).recorded).toBe(true);
    await tick();
    expect(env.gh.merges).toHaveLength(1);
  });

  it("may still ask for changes without it: that merges nothing", async () => {
    const id = await start();
    const res = await review(id, { ...APPROVE, verdict: "request_changes", summary: "Broken" });
    expect(res.recorded).toBe(true);
  });
});
