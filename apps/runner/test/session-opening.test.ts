import { tmpdir } from "node:os";
import type { RunnerEvent, SessionOptions } from "@agent-rishi/contracts";
import {
  FakeProvider,
  type FakeSession,
  type ProviderAdapter,
  ProviderRegistry,
} from "@agent-rishi/providers";
import { afterEach, expect, it, vi } from "vitest";
import { SessionHost } from "../src/session-host";

const options: SessionOptions = {
  sessionId: "s1",
  role: "agent",
  cwd: tmpdir(),
  autonomy: "full",
  mcpServers: [],
  additionalDirectories: [],
  planMode: false,
};

let host: SessionHost | undefined;
afterEach(() => host?.closeAll());

/** A session that opens once `release` is called, with a first message to send. */
function opening(change: (session: FakeSession) => void = () => {}) {
  const inner = new FakeProvider();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const events: RunnerEvent[] = [];
  const opened: FakeSession[] = [];
  const sent: string[] = [];
  const adapter: ProviderAdapter = {
    id: inner.id,
    displayName: inner.displayName,
    detect: () => inner.detect(),
    capabilities: () => inner.capabilities(),
    models: () => inner.models(),
    openSession: async (opts) => {
      await gate;
      const session = (await inner.openSession(opts)) as FakeSession;
      const send = session.send.bind(session);
      session.send = async (input) => {
        sent.push(`${session.autonomy}: ${input.text}`);
        return send(input);
      };
      change(session);
      opened.push(session);
      return session;
    },
  };
  const running = new SessionHost(new ProviderRegistry([adapter]), (e) => events.push(e));
  host = running;
  const started = running.start({
    name: "session.start",
    sessionId: "s1",
    providerId: "fake",
    options,
    checkpoints: false,
    input: { text: "go", attachments: [] },
  });
  started.catch(() => undefined);
  return { running, started, release: () => release(), events, opened, sent };
}

it("closes a session that was stopped while it opened, before its first turn", async () => {
  const s = opening();
  const stopped = s.running.stop("s1");
  s.release();
  await stopped;
  await expect(s.started).rejects.toMatchObject({ code: "session_stopped" });
  expect(s.sent).toEqual([]);
  expect(s.running.list()).toEqual([]);
  expect(s.events.at(-1)).toMatchObject({ state: "exited", reason: "stopped" });
});

it("starts the first turn with the permissions lowered while it opened", async () => {
  const s = opening();
  const lowered = s.running.configure({
    name: "session.configure",
    sessionId: "s1",
    autonomy: "read_only",
  });
  s.release();
  await lowered;
  await s.started;
  expect(s.sent).toEqual(["read_only: go"]);
});

it("starts no turn when they can't be lowered", async () => {
  const s = opening((session) => {
    session.setAutonomy = () => Promise.reject(new Error("no"));
  });
  const lowered = s.running.configure({
    name: "session.configure",
    sessionId: "s1",
    autonomy: "read_only",
  });
  s.release();
  await expect(lowered).rejects.toThrow("no");
  await expect(s.started).rejects.toThrow("no");
  expect(s.sent).toEqual([]);
});

it("runs no turn without the tool kinds declared while it opened", async () => {
  const s = opening((session) => {
    session.setToolKinds = () => Promise.reject(new Error("no"));
  });
  await s.running.setToolKinds([{ server: "x", tool: "y", kind: "spend" } as never]);
  s.release();
  await expect(s.started).rejects.toThrow();
  expect(s.sent).toEqual([]);
  expect(s.running.list()).toEqual([]);
});

it("changes settings one at a time, the permissions before the model", async () => {
  const s = opening();
  s.release();
  await s.started;
  const session = s.opened[0] as FakeSession;
  let model: () => void = () => {};
  vi.spyOn(session, "configure").mockImplementation(
    () =>
      new Promise((_done, fail) => {
        model = () => fail(new Error("refused"));
      }),
  );
  const change = { name: "session.configure", sessionId: "s1" } as const;
  const raised = s.running.configure({ ...change, model: "m", autonomy: "full" });
  const lowered = s.running.configure({ ...change, autonomy: "read_only" });
  await vi.waitFor(() => expect(session.configure).toHaveBeenCalled());
  model();
  await expect(raised).rejects.toThrow("refused");
  await lowered;
  expect(session.autonomy).toBe("read_only");
});
