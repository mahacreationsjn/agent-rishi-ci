import { tmpdir } from "node:os";
import { type SessionOptions, type ToolKindRule, toolKindsDigest } from "@agent-rishi/contracts";
import {
  FakeProvider,
  type FakeSession,
  type ProviderAdapter,
  ProviderRegistry,
} from "@agent-rishi/providers";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommand, type RunnerCore } from "../src/commands";
import { SessionHost } from "../src/session-host";

/** The owner's tool kinds on a runner (`docs/foundation.md` §7, F9a). */

const MAIL: ToolKindRule = { server: "mail", tool: "send_email", kind: "outbound-message" };

const options: SessionOptions = {
  sessionId: "s1",
  role: "agent",
  cwd: tmpdir(),
  autonomy: "full",
  mcpServers: [],
  additionalDirectories: [],
  planMode: false,
};

/** The Fake provider, whose opens wait for `gate` when one is set. */
function fake(sessions: FakeSession[], gate?: Promise<void>): ProviderAdapter {
  const provider = new FakeProvider();
  return {
    id: "fake",
    displayName: "Fake",
    detect: () => provider.detect(),
    capabilities: () => provider.capabilities(),
    models: () => provider.models(),
    openSession: async (opts) => {
      await gate;
      const session = (await provider.openSession(opts)) as FakeSession;
      sessions.push(session);
      return session;
    },
  };
}

const hosts: SessionHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.closeAll()));
});

function host(adapter: ProviderAdapter): SessionHost {
  const h = new SessionHost(new ProviderRegistry([adapter]), () => {});
  hosts.push(h);
  return h;
}

const start = (h: SessionHost, toolKindsDigest?: string) =>
  h.start({
    name: "session.start",
    sessionId: "s1",
    providerId: "fake",
    options,
    checkpoints: false,
    ...(toolKindsDigest ? { toolKindsDigest } : {}),
  });

describe("tool kinds on a runner", () => {
  it("refuses a start or a turn sent with other rules than it has, before doing anything", async () => {
    const sessions: FakeSession[] = [];
    const h = host(fake(sessions));
    await expect(start(h, toolKindsDigest([MAIL]))).rejects.toMatchObject({
      code: "tool_kinds_stale",
    });
    expect(sessions).toEqual([]);
    h.setToolKinds([MAIL]);
    await start(h, toolKindsDigest([MAIL]));
    expect(sessions[0]?.toolKinds).toEqual([MAIL]);
    await expect(
      h.send({
        name: "session.send",
        sessionId: "s1",
        input: { text: "hi", attachments: [] },
        toolKindsDigest: toolKindsDigest([]),
      }),
    ).rejects.toMatchObject({ code: "tool_kinds_stale" });
    await expect(
      h.steer({
        name: "session.steer",
        sessionId: "s1",
        input: { text: "hi", attachments: [] },
        toolKindsDigest: toolKindsDigest([]),
      }),
    ).rejects.toMatchObject({ code: "tool_kinds_stale" });
  });

  it("runs nothing on a provider that can't enforce them while any are declared", async () => {
    const sessions: FakeSession[] = [];
    const plain = fake(sessions);
    const adapter: ProviderAdapter = {
      ...plain,
      capabilities: () => ({ ...plain.capabilities(), toolKinds: false }),
      // A fork and a utility model that would answer, so only the tool kinds refuse them.
      forkConversation: async (token: string) => `${token}:fork`,
      utilityModel: () =>
        ({ defaultModel: "m", runOneShot: async () => ({ text: "ok" }) }) as unknown as ReturnType<
          NonNullable<ProviderAdapter["utilityModel"]>
        >,
    };
    const h = host(adapter);
    await start(h);
    await h.send({ name: "session.send", sessionId: "s1", input: { text: "hi", attachments: [] } });
    h.setToolKinds([MAIL]);
    await expect(
      h.send({ name: "session.send", sessionId: "s1", input: { text: "hi", attachments: [] } }),
    ).rejects.toMatchObject({ code: "tool_kinds_unenforced" });
    await h.closeAll();
    const again = host(adapter);
    again.setToolKinds([MAIL]);
    await expect(start(again)).rejects.toMatchObject({ code: "tool_kinds_unenforced" });
    again.setToolKinds([]);
    await start(again);
    expect(sessions).toHaveLength(2);
    // Nor a compaction, a fork or a utility job on it.
    again.setToolKinds([MAIL]);
    await expect(again.compact("s1")).rejects.toMatchObject({ code: "tool_kinds_unenforced" });
    const core = {
      registry: new ProviderRegistry([adapter]),
      host: again,
    } as unknown as RunnerCore;
    for (const command of [
      { name: "provider.fork", providerId: "fake", resumeToken: "fake-s1", cwd: "." },
      { name: "provider.oneShot", providerId: "fake", prompt: "hi", system: "x", timeoutMs: 1000 },
    ]) {
      await expect(executeCommand(core, command as never)).rejects.toMatchObject({
        code: "tool_kinds_unenforced",
      });
    }
  });

  it("closes a session on such a provider, and aborts its utility job, when they are declared", async () => {
    const sessions: FakeSession[] = [];
    const plain = fake(sessions);
    const adapter: ProviderAdapter = {
      ...plain,
      capabilities: () => ({ ...plain.capabilities(), toolKinds: false }),
    };
    const h = host(adapter);
    await start(h);
    let aborted = false;
    const job = h.utilityJob("fake", undefined, (signal) => {
      return new Promise<string>((_, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      });
    });
    h.setToolKinds([MAIL]);
    await expect(job).rejects.toThrow("aborted");
    expect(aborted).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(h.list().map((s) => s.sessionId)).toEqual([]);
  });

  it("leaves nothing behind when declared while such a session opens, so it can start later", async () => {
    const sessions: FakeSession[] = [];
    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const plain = fake(sessions, gate);
    const h = host({
      ...plain,
      capabilities: () => ({ ...plain.capabilities(), toolKinds: false }),
    });
    const started = start(h);
    h.setToolKinds([MAIL]);
    open();
    await expect(started).rejects.toMatchObject({ code: "tool_kinds_unenforced" });
    expect(h.list()).toEqual([]);
    h.setToolKinds([]);
    await start(h);
    expect(h.list().map((s) => s.sessionId)).toEqual(["s1"]);
  });

  it("gives every session new rules at once, one that was opening included", async () => {
    const sessions: FakeSession[] = [];
    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const h = host(fake(sessions, gate));
    const started = start(h, toolKindsDigest([]));
    // The rules change while the provider opens the session.
    h.setToolKinds([MAIL]);
    open();
    await started;
    expect(sessions[0]?.toolKinds).toEqual([MAIL]);
    // The runner answers once every session has taken them.
    await h.setToolKinds([]);
    expect(sessions[0]?.toolKinds).toEqual([]);
    // The same rules again change nothing: the provider isn't called.
    let calls = 0;
    const session = sessions[0] as FakeSession;
    const own = session.setToolKinds.bind(session);
    session.setToolKinds = (rules) => {
      calls += 1;
      own(rules);
    };
    await h.setToolKinds([]);
    expect(calls).toBe(0);
  });
});
