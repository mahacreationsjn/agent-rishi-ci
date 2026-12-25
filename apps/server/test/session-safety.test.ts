import type { RunnerCommandName, RunnerCommandOf, UserInput } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ingestRunnerEvent } from "../src/events/ingest";
import { McpTokenStore } from "../src/mcp/tokens";
import { retryRunFailed } from "../src/services/inbox-retry";
import { LoopGuard } from "../src/services/orchestration/loop-guard";
import type { ProjectService } from "../src/services/projects/project-service";
import type { RunnerPort } from "../src/services/runner-port";
import { Outbox } from "../src/services/sessions/outbox";
import { SessionRecovery } from "../src/services/sessions/recovery";
import { SessionService, type SessionServiceDeps } from "../src/services/sessions/session-service";
import { WorktreeCleanup } from "../src/services/sessions/worktree-cleanup";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

type Command = RunnerCommandOf<RunnerCommandName>;

let env: GithubEnv;
let calls: Command[];
let tokens: McpTokenStore;
let outbox: Outbox;
let sessions: SessionService;
/** What the runner answers; throws to refuse. */
let answer: (command: Command) => unknown;
let resumed: string[];

const failure = (code: string) => Object.assign(new Error(code), { code });
const runner = {
  isConnected: () => true,
  runnerId: () => "r1",
  providers: () => [],
  mcpProxyUrl: () => null,
  waitForConnection: async () => true,
  request: (async (command: Command) => {
    calls.push(command);
    return answer(command) ?? {};
  }) as RunnerPort["request"],
} as unknown as RunnerPort;
const names = () => calls.map((c) => c.name);
const mint = (id: string) => tokens.mint({ role: "agent", sessionId: id, projectId: "p-gh" });
const input = { text: "go on", attachments: [] };

beforeEach(() => {
  env = createGithubEnv();
  calls = [];
  resumed = [];
  answer = () => undefined;
  tokens = new McpTokenStore(env.db.db);
  outbox = new Outbox(env.db.db, env.store);
  sessions = new SessionService({
    repo: env.repo,
    projects: { get: () => env.githubProject } as unknown as ProjectService,
    runner,
    inbox: env.inbox,
    launcher: {
      resume: async (s: { id: string; autonomy: string }) => {
        resumed.push(`${s.id} ${s.autonomy}`);
      },
    },
    outbox,
    artifacts: {
      externalizeAttachments: (i: UserInput) => i,
      resolveAttachments: (i: UserInput) => i,
    },
    tokens,
  } as unknown as SessionServiceDeps);
});
afterEach(async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await env.close();
});

describe("a session's tokens", () => {
  it("end with Stop, whatever the runner answers", async () => {
    const { id } = env.addSession({ status: "running" });
    const token = mint(id);
    answer = () => {
      throw failure("timeout");
    };
    await expect(sessions.stop(id)).rejects.toBeTruthy();
    expect(tokens.verify(token)).toBeUndefined();
  });

  it("end with its process, but not one minted for the next", () => {
    const { id } = env.addSession({ status: "failed" });
    const old = mint(id);
    const at = new Date(Date.now() + 5).toISOString();
    const event = { kind: "session.process", sessionId: id, state: "crashed" } as const;
    const later = vi.useFakeTimers({ now: Date.now() + 1_000 });
    const next = mint(id);
    ingestRunnerEvent(env.db.db, env.store, "r1", {
      type: "event",
      seq: 1,
      ts: at,
      event,
    } as never);
    later.useRealTimers();
    expect(tokens.verify(old)).toBeUndefined();
    expect(tokens.verify(next)).toBeDefined();
  });
});

describe("a permission level the runner didn't take", () => {
  const lowered = async () => {
    const { id } = env.addSession({ status: "idle", autonomy: "full" });
    answer = () => {
      throw failure("timeout");
    };
    await sessions.update(id, { autonomy: "read_only" });
    calls = [];
    return id;
  };

  it("holds before the next turn, though the model is refused", async () => {
    const id = await lowered();
    await sessions.update(id, { model: "other" });
    calls = [];
    answer = (c) => {
      if (c.name === "session.configure" && c.model) throw failure("connection_model_unknown");
    };
    await sessions.send(id, { input, whenBusy: "queue" });
    expect(calls[0]).toMatchObject({ name: "session.configure", autonomy: "read_only" });
    expect(calls[0]).not.toHaveProperty("model");
    expect(names()).toContain("session.send");
  });

  it("closes a process that can't take it, and opens another at that level", async () => {
    const id = await lowered();
    let closed = false;
    answer = (c) => {
      if (c.name === "session.configure") throw failure("unsupported");
      if (c.name === "session.stop") closed = true;
      if (c.name === "session.send" && closed) throw failure("unknown_session");
    };
    await sessions.send(id, { input, whenBusy: "queue" });
    expect(calls).toContainEqual({ name: "session.stop", sessionId: id, resumable: true });
    expect(resumed).toEqual([`${id} read_only`]);
  });

  it("starts no turn while the runner can't be asked", async () => {
    const id = await lowered();
    await expect(sessions.send(id, { input, whenBusy: "queue" })).rejects.toBeTruthy();
    expect(names()).not.toContain("session.send");
  });
});

it("sends no message to a process whose API key was withdrawn", async () => {
  const { id } = env.addSession({ status: "idle", connectionId: "con_1" } as never);
  sessions.turnHooks.staleKey = () => true;
  answer = (c) => {
    if (c.name === "session.send") throw failure("unknown_session");
  };
  await sessions.send(id, { input, whenBusy: "queue" });
  expect(calls[0]).toEqual({ name: "session.stop", sessionId: id, resumable: true });
  expect(resumed).toHaveLength(1);
});

it("stops, once the runner is back, what was stopped while it was away", async () => {
  const gone = env.addSession({ status: "stopped" });
  const live = env.addSession({ status: "running" });
  answer = (c) =>
    c.name === "runner.status"
      ? { sessions: [{ sessionId: gone.id }, { sessionId: live.id }] }
      : undefined;
  const launcher = { fail: () => {} } as never;
  const recovery = new SessionRecovery({ repo: env.repo, sessions, launcher, runner });
  await recovery.onRunnerReady();
  const stops = calls.filter((c) => c.name === "session.stop");
  expect(stops).toEqual([{ name: "session.stop", sessionId: gone.id }]);
});

describe("archiving", () => {
  const cleanup = () =>
    new WorktreeCleanup({
      repo: env.repo,
      store: env.store,
      runner,
      projects: { get: () => env.githubProject } as never,
      settings: () => ({ worktrees: { autoClean: true, keepDays: 1 } }) as never,
      stopSession: (id) => sessions.stop(id),
    });

  it.each(["interrupted", "failed"] as const)(
    "ends an %s session and its queue",
    async (status) => {
      const { id } = env.addSession({ status, worktreePath: null });
      outbox.push(id, input, "agent-rishi", {});
      const token = mint(id);
      await cleanup().archive(id);
      expect(outbox.peek(id)).toBeUndefined();
      expect(tokens.verify(token)).toBeUndefined();
      expect(env.repo.get(id).status).toBe(status === "failed" ? "failed" : "stopped");
      await sessions.continueAfterRestart(id, "carry on");
      expect(names()).not.toContain("session.send");
    },
  );
});

describe("Retry in the inbox", () => {
  const guard = () =>
    new LoopGuard({ wakes: { reset: () => {} } as never, notices: {} as never, wakePm: vi.fn() });
  const pm = () => env.addSession({ role: "pm", status: "failed", rootThreadId: null });
  const failedTurn = (id: string) =>
    [{ type: "agent.turn.failed", sessionId: id, payload: { threadId: "t" } }] as never;

  it("runs a turn the user didn't start as Agent Rishi's own again", async () => {
    const loops = guard();
    const session = pm();
    loops.turnStarted(session, "automation");
    loops.onEvents(failedTurn(session.id), () => session);
    expect(loops.retrySender(session)).toBe("agent-rishi");
    loops.turnStarted(session, "user");
    loops.onEvents(failedTurn(session.id), () => session);
    expect(loops.retrySender(session)).toBe("user");
    expect(loops.retrySender(env.addSession())).toBe("user");

    const item = { id: "i1", kind: "run_failed", status: "open", sessionId: session.id };
    const send = vi.fn(async () => ({ status: "sent" as const }));
    const inbox = { get: () => item, close: () => item, find: () => item } as never;
    const sender = () => "agent-rishi" as const;
    const runnable = () => ({ runnable: true }) as never;
    await retryRunFailed({ inbox, repo: env.repo, sessions: { send }, runnable, sender }, "i1");
    expect(send).toHaveBeenCalledWith(session.id, expect.anything(), "agent-rishi");
  });

  it("takes the user's word from a turn someone else's message goes into", () => {
    const loops = guard();
    const session = pm();
    const led = () => loops.humanLed({ caller: "mcp", sessionId: session.id } as never);
    loops.turnStarted(session, "user");
    loops.steered(session, "user");
    expect(led()).toBe(true);
    loops.steered(session, "agent-rishi");
    expect(led()).toBe(false);
  });
});
