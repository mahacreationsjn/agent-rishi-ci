import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FORK_POINT_MISSING } from "../src/adapter";
import { CodexAdapter } from "../src/codex/adapter";
import { forkCodexThread } from "../src/codex/fork";
import { scratchFolder } from "../src/util/scratch-folder";

const fakeCodex = {
  kind: "node-script" as const,
  path: process.execPath,
  script: join(import.meta.dirname, "fixtures", "fake-codex", "app-server.mjs"),
};

type Logged = { method: string; params: Record<string, unknown> };
const requests = (file: string): Logged[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : [];

function logFile(): string {
  const log = join(mkdtempSync(join(tmpdir(), "agent-rishi-codex-fork-")), "requests.log");
  process.env.FAKE_CODEX_LOG = log;
  return log;
}

afterEach(() => {
  delete process.env.FAKE_CODEX_LOG;
});

describe("Codex fork", () => {
  it("reports the fork capability and can fork", () => {
    const adapter = new CodexAdapter();
    expect(adapter.capabilities().fork).toBe(true);
    expect(typeof adapter.forkConversation).toBe("function");
  });

  it("copies the thread with thread/fork and returns the new thread's id", async () => {
    const log = logFile();
    await expect(forkCodexThread(fakeCodex, "thread-source", {})).resolves.toBe("thread-fork-1");
    const methods = requests(log).map((r) => r.method);
    // The source is unarchived for the fork (it wasn't archived here); the copy is archived, so
    // the Codex apps don't list it until a session resumes it.
    expect(methods).toEqual(["initialize", "thread/unarchive", "thread/fork", "thread/archive"]);
    expect(requests(log).find((r) => r.method === "thread/archive")?.params).toEqual({
      threadId: "thread-fork-1",
    });
    expect(requests(log).find((r) => r.method === "thread/fork")?.params).toEqual({
      threadId: "thread-source",
      // Never the project's folder, whose own Codex config would be loaded.
      cwd: scratchFolder(),
      excludeTurns: true,
    });
  });

  it("confirms the thread holds the turn, then ends the copy with it (lastTurnId)", async () => {
    const log = logFile();
    const cwd = tmpdir();
    const adapter = new CodexAdapter({ executable: fakeCodex });
    // turn-1 is on the second page of the turn list.
    await expect(adapter.forkConversation("thread-source", { cwd, upTo: "turn-1" })).resolves.toBe(
      "thread-fork-1",
    );
    expect(requests(log).map((r) => r.method)).toEqual([
      "initialize",
      "thread/unarchive",
      "thread/turns/list",
      "thread/turns/list",
      "thread/fork",
      "thread/archive",
    ]);
    expect(requests(log).find((r) => r.method === "thread/fork")?.params).toEqual({
      threadId: "thread-source",
      // Never the project's folder, whose own Codex config would be loaded.
      cwd: scratchFolder(),
      excludeTurns: true,
      lastTurnId: "turn-1",
    });
  });

  it("refuses a turn the thread no longer holds, without forking", async () => {
    const log = logFile();
    const adapter = new CodexAdapter({ executable: fakeCodex });
    await expect(
      adapter.forkConversation("thread-source", { cwd: tmpdir(), upTo: "turn-gone" }),
    ).rejects.toMatchObject({ code: FORK_POINT_MISSING });
    expect(requests(log).some((r) => r.method === "thread/fork")).toBe(false);
  });

  it("leaves the decision to thread/fork when the turn list can't be read", async () => {
    const log = logFile();
    const cwd = tmpdir();
    const adapter = new CodexAdapter({ executable: fakeCodex });
    await expect(adapter.forkConversation("old-codex", { cwd, upTo: "turn-2" })).resolves.toBe(
      "thread-fork-1",
    );
    expect(requests(log).find((r) => r.method === "thread/fork")?.params).toMatchObject({
      lastTurnId: "turn-2",
    });
  });

  it("refuses a turn thread/fork no longer finds when the list can't be read", async () => {
    const log = logFile();
    const adapter = new CodexAdapter({ executable: fakeCodex });
    // Like Codex 0.160: the short-lived app-server hasn't loaded the thread, so it can't list it.
    await expect(
      adapter.forkConversation("unloaded", { cwd: tmpdir(), upTo: "turn-gone" }),
    ).rejects.toMatchObject({
      code: FORK_POINT_MISSING,
      message: expect.stringMatching(/turn not found: turn-gone/),
    });
    expect(requests(log).map((r) => r.method)).toEqual([
      "initialize",
      "thread/unarchive",
      "thread/turns/list",
      "thread/fork",
    ]);
  });

  it("refuses a deleted thread when forking at a turn", async () => {
    logFile();
    const adapter = new CodexAdapter({ executable: fakeCodex });
    await expect(
      adapter.forkConversation("missing", { cwd: tmpdir(), upTo: "turn-2" }),
    ).rejects.toMatchObject({
      code: FORK_POINT_MISSING,
      message: expect.stringMatching(/no rollout found for thread id missing/),
    });
  });

  it("keeps any other refusal a plain failure", async () => {
    logFile();
    const adapter = new CodexAdapter({ executable: fakeCodex });
    const failure = await adapter
      .forkConversation("unloaded", { cwd: tmpdir(), upTo: "turn-running" })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as { code?: string }).code).toBeUndefined();
    expect((failure as Error).message).toMatch(
      /Could not fork Codex thread unloaded: lastTurnId 'turn-running' identifies an in-progress turn/,
    );
  });

  it("forks forkFrom as a session opens, then resumes the copy (never the original)", async () => {
    const log = logFile();
    const adapter = new CodexAdapter({ executable: fakeCodex });
    const session = await adapter.openSession({
      sessionId: "s2",
      role: "agent",
      cwd: tmpdir(),
      autonomy: "auto",
      mcpServers: [],
      additionalDirectories: [],
      planMode: false,
      forkFrom: "thread-source",
    });
    try {
      const threadCalls = requests(log).filter((r) => r.method.startsWith("thread/"));
      expect(threadCalls.map((r) => [r.method, r.params.threadId])).toEqual([
        ["thread/unarchive", "thread-source"],
        ["thread/fork", "thread-source"],
        ["thread/archive", "thread-fork-1"],
        ["thread/unarchive", "thread-fork-1"],
        ["thread/resume", "thread-fork-1"],
      ]);
    } finally {
      await session.close();
    }
  });

  it("says which thread could not be copied, and a whole copy stays a plain failure", async () => {
    logFile();
    const failure = await forkCodexThread(fakeCodex, "missing", {}).catch(
      (error: unknown) => error,
    );
    expect((failure as Error).message).toMatch(
      /Could not fork Codex thread missing: no rollout found for thread id missing/,
    );
    expect((failure as { code?: string }).code).toBeUndefined();
  });
});
