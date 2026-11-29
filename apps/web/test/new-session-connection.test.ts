import type { Connection, ProviderInfo } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import {
  buildStartRequest,
  type DraftDefaults,
  emptyChoice,
  pickModel,
  resolveDraftChoice,
} from "@/lib/new-session";

const provider = (id: string): ProviderInfo =>
  ({
    id,
    displayName: id,
    models: [{ id: `${id}-default`, isDefault: true, efforts: [] }],
    capabilities: { planMode: true, reasoningEffort: true },
  }) as unknown as ProviderInfo;

const connection = (over: Partial<Connection> = {}): Connection => ({
  id: `con_${"1".repeat(32)}`,
  name: "xAI",
  provider: "xai",
  kind: "api-key",
  baseUrl: null,
  vaultItemId: `vlt_${"2".repeat(32)}`,
  owner: `own_${"3".repeat(32)}`,
  scope: "personal",
  createdAt: "2026-11-28T00:00:00.000Z",
  updatedAt: "2026-11-28T00:00:00.000Z",
  level: "verified",
  verifiedAt: "2026-11-28T00:00:00.000Z",
  lastCheck: null,
  models: [
    { id: "grok-a", name: null, manual: false, toolCheck: null },
    { id: "grok-b", name: null, manual: false, toolCheck: null },
  ],
  ...over,
});

const defaults = (connections: Connection[]): DraftDefaults => ({
  providers: [provider("claude"), provider("opencode")],
  project: undefined,
  agent: null,
  defaultAutonomy: "auto",
  connections,
});

describe("a new session on a connection", () => {
  it("runs in the connection's CLI with its model, and asks the server by connection", () => {
    const c = connection();
    const choice = { ...emptyChoice, connection: { id: c.id, model: "grok-b" } };
    const resolved = resolveDraftChoice(choice, defaults([c]));
    expect(resolved).toMatchObject({ connection: { id: c.id, model: "grok-b" }, effort: null });
    expect(resolved.provider?.id).toBe("opencode");
    const request = buildStartRequest("p1", { text: "hi" }, resolved, "");
    expect(request).toMatchObject({ connectionId: c.id, model: "grok-b" });
    expect(request).not.toHaveProperty("provider");
    expect(request).not.toHaveProperty("effort");
  });

  it("starts nothing, rather than a sign-in session, while the picked connection can't be used", () => {
    const c = connection();
    const choice = { ...emptyChoice, connection: { id: c.id, model: "grok-a" } };
    const cases: Array<[Connection[] | undefined, RegExp]> = [
      // Still loading, or the list failed.
      [undefined, /still loading/],
      [[], /isn't verified any more/],
      [[connection({ level: "credential_found" })], /isn't verified any more/],
      [[connection({ models: [] })], /lists no models/],
      [[connection({ provider: "gemini" })], /runs in gemini, which isn't loaded/],
    ];
    for (const [list, why] of cases) {
      const resolved = resolveDraftChoice(choice, { ...defaults([]), connections: list });
      expect(resolved.connection).toBeNull();
      expect(resolved.connectionUnavailable).toMatch(why);
      expect(() => buildStartRequest("p1", { text: "hi" }, resolved, "")).toThrow(why);
    }
    // Choosing CLI sign-in again starts on it.
    const signIn = resolveDraftChoice({ ...choice, connection: null }, defaults([]));
    expect(signIn.connectionUnavailable).toBeNull();
    expect(buildStartRequest("p1", { text: "hi" }, signIn, "")).not.toHaveProperty("connectionId");
  });

  it("takes the connection's first model when the picked one is gone, and leaves it on a sign-in pick", () => {
    const c = connection();
    const choice = { ...emptyChoice, connection: { id: c.id, model: "retired" } };
    expect(resolveDraftChoice(choice, defaults([c])).connection?.model).toBe("grok-a");
    const back = pickModel(choice, { provider: "claude", model: null, effort: null });
    expect(back.connection).toBeNull();
  });
});
