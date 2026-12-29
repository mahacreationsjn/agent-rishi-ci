import { tmpdir } from "node:os";
import type { AgentEvent, RunnerEvent, SessionOptions } from "@agent-rishi/contracts";
import {
  AsyncQueue,
  FakeProvider,
  type ProviderAdapter,
  ProviderRegistry,
  type ProviderSession,
} from "@agent-rishi/providers";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommand, type RunnerCore } from "../src/commands";
import { OperationReceipts } from "../src/receipts";
import { SessionHost } from "../src/session-host";

const KEY = "sk-conn-test-0123456789abcdef";

let host: SessionHost | undefined;
afterEach(async () => {
  await host?.closeAll();
  host = undefined;
});

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setImmediate(r));
  }
}

const apiConnection = {
  connectionId: "con_1",
  provider: "openai-compatible" as const,
  baseUrl: "http://127.0.0.1:9/v1",
  key: KEY,
  models: ["m-1", "m-2"],
};

const options: SessionOptions = {
  sessionId: "s1",
  role: "agent",
  cwd: tmpdir(),
  autonomy: "auto",
  mcpServers: [],
  additionalDirectories: [],
  planMode: false,
  model: "m-1",
  apiConnection,
};

/** An "opencode" adapter that records what it was opened with and echoes the key back. */
function echoing() {
  const events = new AsyncQueue<AgentEvent>();
  let opened: SessionOptions | undefined;
  const session: ProviderSession = {
    events,
    send: async () => {},
    steer: async () => {},
    interrupt: async () => {},
    compact: async () => {},
    respond: async () => {},
    close: async () => events.close(),
    resumeToken: () => "t-1",
  };
  const adapter: ProviderAdapter = {
    id: "opencode",
    displayName: "Echo",
    detect: () => new FakeProvider().detect(),
    capabilities: () => new FakeProvider().capabilities(),
    models: () => [],
    openSession: async (opts) => {
      opened = opts;
      events.push({ type: "thread.started", thread: { id: "root" } });
      events.push({ type: "turn.started", threadId: "root", turnId: "u1" });
      const base = { threadId: "root", turnId: "u1", itemId: "i1" };
      events.push({
        type: "item.delta",
        ...base,
        delta: { type: "tool_output", text: `KEY=${KEY.slice(0, 12)}` },
      });
      events.push({
        type: "item.delta",
        ...base,
        delta: { type: "tool_output", text: `${KEY.slice(12)}\n` },
      });
      events.push({
        type: "item.completed",
        ...base,
        item: {
          id: "i1",
          type: "assistant_message",
          text: `the key is ${KEY}`,
          status: "completed",
        },
      } as unknown as AgentEvent);
      return session;
    },
  };
  return { adapter, opened: () => opened };
}

describe("a session on an API-key connection", () => {
  it("hands the key to its CLI and hides it in every event it emits", async () => {
    const { adapter, opened } = echoing();
    const emitted: RunnerEvent[] = [];
    host = new SessionHost(new ProviderRegistry([adapter]), (e) => emitted.push(e));
    await host.start({
      name: "session.start",
      sessionId: "s1",
      providerId: "opencode",
      options,
      checkpoints: false,
    });
    await until(() => emitted.some((e) => e.kind === "agent" && e.event.type === "item.completed"));
    // OpenCode gets the key through its proxy, never its environment.
    expect(opened()?.apiConnection?.key).toBe(KEY);
    expect(JSON.stringify(opened()?.env ?? {})).not.toContain(KEY);
    expect(opened()?.model).toBe("rishi-connection/m-1");
    const text = JSON.stringify(emitted);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(KEY.slice(0, 12));
    expect(text).not.toContain(KEY.slice(12));
    expect(text).toContain("[redacted]");
  });

  it("hides an environment secret as well, in a session without a connection", async () => {
    const { adapter, opened } = echoing();
    const emitted: RunnerEvent[] = [];
    host = new SessionHost(new ProviderRegistry([adapter]), (e) => emitted.push(e));
    const { apiConnection: _none, ...plain } = options;
    await host.start({
      name: "session.start",
      sessionId: "s1",
      providerId: "opencode",
      options: { ...plain, env: { DATABASE_TOKEN: KEY } },
      checkpoints: false,
    });
    await until(() => emitted.some((e) => e.kind === "agent" && e.event.type === "item.completed"));
    expect(opened()?.env?.DATABASE_TOKEN).toBe(KEY);
    const hidden = () => {
      const text = JSON.stringify(emitted);
      for (const part of [KEY, KEY.slice(0, 12), KEY.slice(12)]) expect(text).not.toContain(part);
      expect(text).toContain("[redacted]");
    };
    hidden();
    // Opened again without it, the agent may still remember the value and repeat it.
    await host.stop("s1");
    emitted.length = 0;
    const again = echoing();
    const registry = (host as unknown as { registry: ProviderRegistry }).registry;
    registry.get = () => again.adapter;
    await host.start({
      name: "session.start",
      sessionId: "s1",
      providerId: "opencode",
      options: plain,
      checkpoints: false,
    });
    await until(() => emitted.some((e) => e.kind === "agent" && e.event.type === "item.completed"));
    hidden();
  });

  it("hides the key in a command's error, even one that comes after the session ended", async () => {
    const { adapter } = echoing();
    let sends = 0;
    const open = adapter.openSession.bind(adapter);
    adapter.openSession = async (opts) => {
      const session = await open(opts);
      session.send = async () => {
        sends++;
        // The second send ends the session first, so the host has forgotten the key by then.
        if (sends === 2) {
          await session.close();
          await until(() => host?.list().length === 0);
        }
        throw new Error(`provider said: bad key ${KEY}`);
      };
      return session;
    };
    const receipts = new OperationReceipts();
    host = new SessionHost(new ProviderRegistry([adapter]), () => {}, { receipts });
    const core = { host, backend: "local", isDraining: () => false } as unknown as RunnerCore;
    // The first message goes with the start.
    const started = executeCommand(core, {
      name: "session.start",
      sessionId: "s1",
      providerId: "opencode",
      options,
      checkpoints: false,
      operationId: "op-1",
      input: { text: "hi", attachments: [] },
    });
    await expect(started).rejects.toThrow("bad key [redacted]");
    // What is kept for a server that asks again later hides it too.
    expect(receipts.get("op-1")).toMatchObject({
      error: { message: "provider said: bad key [redacted]" },
    });
    const sent = executeCommand(core, {
      name: "session.send",
      sessionId: "s1",
      input: { text: "again", attachments: [] },
    });
    await expect(sent).rejects.toThrow("bad key [redacted]");
    await sent.catch((e: Error) => expect(`${e.message}${e.stack}`).not.toContain(KEY));
    expect(sends).toBe(2);
  });

  it("reports the connection's own model id, and changes only to another it lists", async () => {
    const { adapter } = echoing();
    const open = adapter.openSession.bind(adapter);
    const configured: Array<string | null | undefined> = [];
    adapter.openSession = async (opts) => {
      const session = await open(opts);
      (session.events as AsyncQueue<AgentEvent>).push({
        type: "session.updated",
        model: "rishi-connection/m-1",
      });
      session.configure = async (change) => {
        configured.push(change.model);
      };
      return session;
    };
    const emitted: RunnerEvent[] = [];
    host = new SessionHost(new ProviderRegistry([adapter]), (e) => emitted.push(e));
    await host.start({
      name: "session.start",
      sessionId: "s1",
      providerId: "opencode",
      options,
      checkpoints: false,
    });
    await until(() =>
      emitted.some((e) => e.kind === "agent" && e.event.type === "session.updated"),
    );
    const updated = emitted.find((e) => e.kind === "agent" && e.event.type === "session.updated");
    expect(updated).toMatchObject({ event: { model: "m-1" } });
    // OpenCode would switch to a model on its own sign-in as readily.
    for (const model of ["anthropic/claude-x", null]) {
      await expect(
        host.configure({ name: "session.configure", sessionId: "s1", model }),
      ).rejects.toMatchObject({ code: "connection_model_unknown" });
    }
    await host.configure({ name: "session.configure", sessionId: "s1", model: "m-2" });
    expect(configured).toEqual(["rishi-connection/m-2"]);
  });

  it("refuses a connection opened in another CLI, without quoting the key", async () => {
    const { adapter } = echoing();
    const emitted: RunnerEvent[] = [];
    host = new SessionHost(new ProviderRegistry([adapter]), (e) => emitted.push(e));
    const wrong = {
      ...options,
      apiConnection: { ...apiConnection, provider: "anthropic" as const },
    };
    await expect(
      host.start({
        name: "session.start",
        sessionId: "s1",
        providerId: "opencode",
        options: wrong,
        checkpoints: false,
      }),
    ).rejects.toThrow(/runs in claude/);
    expect(JSON.stringify(emitted)).not.toContain(KEY);
  });
});
