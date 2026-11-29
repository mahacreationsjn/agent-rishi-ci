import { tmpdir } from "node:os";
import { type SessionOptions, type ToolKindRule, toolKindsDigest } from "@agent-rishi/contracts";
import {
  FakeProvider,
  type FakeSession,
  type ProviderAdapter,
  ProviderRegistry,
} from "@agent-rishi/providers";
import { afterEach, describe, expect, it } from "vitest";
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
    h.setToolKinds([]);
    expect(sessions[0]?.toolKinds).toEqual([]);
  });
});
