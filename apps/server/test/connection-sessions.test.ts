import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionDetail, StartSessionResponse } from "@agent-rishi/contracts";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunningServer, startServer } from "../src";
import { connections } from "../src/db/schema-connections";
import { connectionDestination } from "../src/services/connections/connection-service";
import { connectionEnv, TEST_KEY as KEY, providerStub } from "./support/connection-env";
import { removeTree } from "./support/remove-tree";

const TOKEN = "c".repeat(64);
const models = { body: { data: [{ id: "claude-x" }, { id: "claude-y" }], has_more: false } };

describe("starting a session on a connection", () => {
  let home: string;
  let server: RunningServer;
  let projectId: string;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "agent-rishi-conn-sessions-"));
    mkdirSync(join(home, "work", "app"), { recursive: true });
    server = await startServer({
      port: 0,
      dataDir: join(home, "data"),
      token: TOKEN,
      runner: false,
      secrets: "memory",
      checkSetupOnStart: false,
      userHome: join(home, "user"),
      connections: { fetch: providerStub(() => models, { requireKey: true }).fetch },
    });
    const made = await call("POST", "/projects", {
      source: { type: "local", path: join(home, "work", "app") },
    });
    projectId = (made.json() as { project: { id: string } }).project.id;
  });
  afterEach(async () => {
    await server.close();
    await removeTree(home);
  });

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${server.url}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, json: () => JSON.parse(text) as Record<string, unknown> };
  };

  async function connection() {
    const key = await call("POST", "/vault/items", {
      kind: "api-credential",
      name: "Key",
      provider: "anthropic",
      value: KEY,
    });
    const made = await call("POST", "/connections", {
      name: "Anthropic",
      provider: "anthropic",
      vaultItemId: key.json().id,
    });
    return made.json() as { id: string; level: string };
  }

  it("runs in the connection's CLI with a model it lists, and records the connection", async () => {
    const c = await connection();
    expect(c.level).toBe("verified");
    const res = await call("POST", "/sessions", {
      projectId,
      connectionId: c.id,
      model: "claude-y",
      input: { text: "hi" },
    });
    const start = StartSessionResponse.parse(res.json());
    if (start.status !== "started") throw new Error("expected started");
    await server.services.sessions.launching.get(start.sessionId);
    const { session } = SessionDetail.parse(
      (await call("GET", `/sessions/${start.sessionId}`)).json(),
    );
    expect(session).toMatchObject({ provider: "claude", connectionId: c.id, model: "claude-y" });
    expect(JSON.stringify(session)).not.toContain(KEY);

    // A later model change stays on the connection's own list.
    const sessions = server.services.sessions;
    for (const model of ["other-model", null]) {
      expect(() => sessions.update(session.id, { model })).toThrow(
        expect.objectContaining({ code: "connection_model_unknown" }),
      );
    }
    await expect(sessions.update(session.id, { model: "claude-x" })).resolves.toMatchObject({
      model: "claude-x",
    });
  });

  it("refuses an unknown model, another CLI, or an unverified connection", async () => {
    const c = await connection();
    const model = await call("POST", "/sessions", { projectId, connectionId: c.id, model: "nope" });
    expect(model.status).toBe(400);
    expect(model.json()).toMatchObject({ error: { code: "connection_model_unknown" } });
    const cli = await call("POST", "/sessions", {
      projectId,
      connectionId: c.id,
      provider: "codex",
    });
    expect(cli.json()).toMatchObject({ error: { code: "connection_provider_mismatch" } });

    const down = await call("POST", "/connections", {
      name: "Down",
      provider: "openai-compatible",
      baseUrl: "https://down.example.test/no-models",
    });
    const id = (down.json() as { id: string }).id;
    await call("PATCH", `/connections/${id}`, { manualModels: ["m"] });
    // The stub lists models for every address, so make this one unverified by hand.
    server.database.client.exec(
      `UPDATE connections SET level = 'credential_found' WHERE id = '${id}'`,
    );
    const unverified = await call("POST", "/sessions", { projectId, connectionId: id, model: "m" });
    expect(unverified.json()).toMatchObject({ error: { code: "connection_not_verified" } });
  });
});

describe("a connection session's key", () => {
  it("is read for the session under its connection's grant, and audited with the session", async () => {
    const env = await connectionEnv(providerStub(() => models, { requireKey: true }).fetch);
    try {
      const item = env.vault.create({
        kind: "api-credential",
        name: "Key",
        provider: "anthropic",
        value: KEY,
      });
      const c = await env.service.create({
        name: "A",
        provider: "anthropic",
        vaultItemId: item.id,
      });
      const session = { id: "s1", connectionId: c.id, role: "agent", projectId: "p1" };
      expect(env.service.sessionConnection(session)).toEqual({
        connectionId: c.id,
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        key: KEY,
        models: ["claude-x", "claude-y"],
      });
      expect(env.vault.audit({ itemId: item.id, limit: 1 })[0]).toMatchObject({
        action: "item.used",
        sessionId: "s1",
      });
      // Checked as the connection is at this start, not as it was when the session was made.
      expect(() => env.service.sessionConnection({ ...session, model: "claude-y" })).not.toThrow();
      expect(() => env.service.sessionConnection({ ...session, model: "retired" })).toThrow(
        expect.objectContaining({ code: "connection_model_unknown" }),
      );
      // Its process holds the key it was opened with, for as long as that key may be used.
      expect(env.service.staleKey(session)).toBe(false);
      expect(env.service.staleKey({ ...session, id: "never-opened" })).toBe(true);
      expect(env.service.staleKey({ ...session, id: "never-opened" }, true)).toBe(false);
      env.db.update(connections).set({ level: "configured" }).where(eq(connections.id, c.id)).run();
      expect(() => env.service.sessionConnection(session)).toThrow(
        expect.objectContaining({ code: "connection_not_verified" }),
      );
      env.db.update(connections).set({ level: "verified" }).where(eq(connections.id, c.id)).run();
      for (const g of env.vault.listGrants(item.id)) {
        if (g.destination === connectionDestination(c.id)) env.vault.revoke(g.id);
      }
      expect(env.service.staleKey(session, true)).toBe(true);
      expect(() => env.service.sessionConnection(session)).toThrow(
        expect.objectContaining({ code: "connection_key_unavailable" }),
      );
    } finally {
      env.dispose();
    }
  });
});
