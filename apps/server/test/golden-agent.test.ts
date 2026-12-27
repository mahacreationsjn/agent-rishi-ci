import type { GoldenTask, SessionDetail } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { type GoldenApi, sessionExecutor } from "../src/services/evals/golden-agent";
import { loadGoldenDataset } from "../src/services/evals/golden-runner";
import { sampleSession } from "./helpers";
import { createFactoryEnv } from "./support/factory-env";

/** An agent that asks while a golden task runs: nobody is there to answer (docs/evals.md). */
const task = loadGoldenDataset().tasks[0] as GoldenTask;
const env = createFactoryEnv();
const { project } = env;
env.close();
const detected = {
  isGitRepo: true,
  gitRoot: null,
  remoteUrl: null,
  github: null,
  defaultBranch: "main",
  currentBranch: "main",
  packageManager: null,
  suggestedSetupCommands: [],
};
const usage = { inputTokens: 5, outputTokens: 5, costUsd: 0.02 };

/** A session that asks `requests`, one after the other, and is done once they are answered. */
function asking(requests: object[]) {
  const answered: { requestId: string; response: Record<string, unknown> }[] = [];
  const api: GoldenApi = async (method, path, body) => {
    const ok = (b: unknown) => ({ status: 200, body: b });
    if (path === "/projects") return ok({ project, detected });
    if (method === "POST" && path === "/sessions") {
      return ok({ status: "started", sessionId: sampleSession.id });
    }
    if (path.endsWith("/respond")) {
      answered.push(body as (typeof answered)[number]);
      return ok({ ok: true });
    }
    const open = requests[answered.length];
    if (path.includes("/snapshot")) return ok({ items: open ? [{ item: open }] : [] });
    const detail: SessionDetail = {
      session: { ...sampleSession, status: open ? "waiting" : "idle" },
      usage: open ? null : (usage as SessionDetail["usage"]),
      followups: null,
      startMeta: null,
      queuedMessages: 0,
    };
    return ok(detail);
  };
  return { api, answered };
}

describe("a golden task's agent that asks", () => {
  const base = { id: "i1", status: "in_progress" };
  it("is told no, or to decide itself, and goes on", async () => {
    const { api, answered } = asking([
      { ...base, kind: "approval_request", requestId: "r1", action: "command", title: "Run it" },
      {
        ...base,
        kind: "user_question",
        requestId: "r2",
        questions: [{ id: "q1", question: "Which one?" }],
      },
    ]);
    const res = await sessionExecutor(api, { provider: "claude" }, { pollMs: 1 })(task, "/tmp/x");
    expect(res).toMatchObject({ error: null, costUsd: 0.02 });
    expect(answered[0]).toMatchObject({
      requestId: "r1",
      response: { kind: "approval", decision: "deny", decidedBy: "policy" },
    });
    expect(answered[1]).toMatchObject({
      requestId: "r2",
      response: { kind: "answer", answers: { q1: [expect.stringMatching(/Decide/)] } },
    });
  });

  it("keeps its run when the server doesn't answer for a moment, and is stopped when it never does", async () => {
    const { api } = asking([]);
    let failures = 2;
    const busy: GoldenApi = async (method, path, body) => {
      if (method === "GET" && failures-- > 0) throw new TypeError("fetch failed");
      return api(method, path, body);
    };
    const run = sessionExecutor(busy, { provider: "claude" }, { pollMs: 1 });
    expect(await run(task, "/tmp/x")).toMatchObject({ error: null, costUsd: 0.02 });

    const stops: string[] = [];
    const gone: GoldenApi = async (method, path, body) => {
      if (method === "GET") throw new TypeError("fetch failed");
      if (path.endsWith("/stop")) stops.push(path);
      return api(method, path, body);
    };
    const brief = { pollMs: 1, timeoutMs: 20, settleMs: 20 };
    const lost = sessionExecutor(gone, { provider: "claude" }, brief);
    await expect(lost(task, "/tmp/x")).rejects.toThrow(/fetch failed/);
    expect(stops).toHaveLength(1);
  });

  it("still says what it spent when the server only answers again after the stop", async () => {
    const { api } = asking([]);
    let failures = Number.POSITIVE_INFINITY;
    const stalled: GoldenApi = async (method, path, body) => {
      if (method === "GET" && failures-- > 0) throw new TypeError("fetch failed");
      if (path.endsWith("/stop")) failures = 3;
      return api(method, path, body);
    };
    const run = sessionExecutor(stalled, { provider: "claude" }, { pollMs: 1, timeoutMs: 20 });
    expect(await run(task, "/tmp/x")).toMatchObject({
      error: expect.stringMatching(/^Not done after/),
      costUsd: 0.02,
    });
  });

  it("says when the provider broke it off, and until when", async () => {
    const { api } = asking([]);
    const retryAt = "2026-12-26T14:00:00.000Z";
    const stops: string[] = [];
    const limited =
      (kind: string): GoldenApi =>
      async (method, path, body) => {
        if (path.endsWith("/stop")) stops.push(path);
        if (!path.includes("/snapshot")) return api(method, path, body);
        const error = { message: "You've hit your limit", kind, retryAt };
        return { status: 200, body: { items: [], turns: [{ status: "failed", error }] } };
      };
    const run = (kind: string) =>
      sessionExecutor(limited(kind), { provider: "claude" }, { pollMs: 1 })(task, "/tmp/x");
    expect(await run("usage_limit")).toMatchObject({
      brokenOff: { retryAt: Date.parse(retryAt) },
      error: expect.stringMatching(/broke it off/),
      costUsd: 0.02,
    });
    expect(stops).toHaveLength(1);
    expect(await run("fatal")).not.toHaveProperty("brokenOff");
  });

  it("is stopped once it is done, so that its process doesn't stay beside the next task", async () => {
    const { api } = asking([]);
    const calls: string[] = [];
    const watched: GoldenApi = async (method, path, body) => {
      calls.push(`${method} ${path.replace(sampleSession.id, "s")}`);
      return api(method, path, body);
    };
    const run = sessionExecutor(watched, { provider: "claude" }, { pollMs: 1 });
    expect(await run(task, "/tmp/x")).toMatchObject({ error: null, costUsd: 0.02 });
    expect(calls.filter((c) => c.endsWith("/stop"))).toEqual(["POST /sessions/s/stop"]);
    expect(calls.at(-1)).toBe("POST /sessions/s/stop");
  });

  it("is stopped when its time is over", async () => {
    const never = { ...base, status: "completed", kind: "approval_request", requestId: "r1" };
    const { api } = asking([never]);
    const run = sessionExecutor(api, { provider: "claude" }, { pollMs: 1, timeoutMs: 20 });
    expect((await run(task, "/tmp/x")).error).toMatch(/Not done after/);
  });
});
