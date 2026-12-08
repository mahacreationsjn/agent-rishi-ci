import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunningServer, startServer } from "../src";
import { listModelChoices, startSession } from "../src/mcp/tools/pm/sessions";
import { removeTree } from "./support/remove-tree";

const TOKEN = "d".repeat(64);

describe("PM API connection selection, policy fallback, and queuing", () => {
  let home: string;
  let server: RunningServer;
  let projectId: string;
  let sarvamConnectionId: string;

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${server.url}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, json: () => JSON.parse(text) as Record<string, unknown> };
  };

  const pmCtx = () =>
    ({
      services: server.services,
      role: "pm",
      caller: "mcp",
      signal: new AbortController().signal,
      projectId,
      sessionId: null,
    }) as never;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "agent-rishi-pm-conn-"));
    mkdirSync(join(home, "work", "app"), { recursive: true });
    const dataDir = join(home, "data");
    mkdirSync(join(dataDir, "profiles"), { recursive: true });
    writeFileSync(
      join(dataDir, "profiles", "project-policy.yaml"),
      [
        "version: 1",
        "name: Project Policy",
        "allow:",
        "  code-agent:",
        "    - source: sarvam-ai",
        '      models: ["sarvam-105b"]',
        "    - source: sign-in:fake",
        '      models: ["*"]',
      ].join("\n"),
    );

    server = await startServer({
      port: 0,
      dataDir,
      token: TOKEN,
      runner: false,
      secrets: "memory",
      checkSetupOnStart: false,
      enableFakeProvider: true,
      userHome: join(home, "user"),
      connections: {
        fetch: (async (url: string | URL | Request) => {
          const target = String(url);
          if (target.endsWith("/models")) {
            return new Response(
              JSON.stringify({ data: [{ id: "sarvam-105b" }, { id: "sarvam-blocked" }] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: "assistant",
                    tool_calls: [
                      {
                        id: "call_1",
                        type: "function",
                        function: { name: "add_numbers", arguments: '{"a":17,"b":25}' },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as typeof fetch,
      },
    });

    const made = await call("POST", "/projects", {
      source: { type: "local", path: join(home, "work", "app") },
    });
    projectId = (made.json() as { project: { id: string } }).project.id;

    const key = await call("POST", "/vault/items", {
      kind: "api-credential",
      name: "Sarvam Key",
      provider: "sarvam-ai",
      value: "sk-sarvam-test-key",
    });
    const conn = await call("POST", "/connections", {
      name: "Sarvam AI",
      provider: "sarvam-ai",
      vaultItemId: key.json().id,
    });
    sarvamConnectionId = (conn.json() as { id: string }).id;
    await call("POST", `/connections/${sarvamConnectionId}/models/check`, {
      model: "sarvam-105b",
    });
    await call("PATCH", "/settings", { models: { profile: "project-policy" } });
  });

  afterEach(async () => {
    await server.close();
    await removeTree(home);
  });

  it("lets the PM inspect permitted connection/model pairs and assign sarvam-105b directly", async () => {
    const listed = (await listModelChoices.handler({}, pmCtx())) as {
      choices: Array<{
        connectionId: string | null;
        model: string | null;
        toolCheck: string | null;
        allowedByPolicy: boolean;
        available: boolean;
      }>;
    };
    const sarvamAllowed = listed.choices.find(
      (c) => c.connectionId === sarvamConnectionId && c.model === "sarvam-105b",
    );
    const sarvamBlocked = listed.choices.find(
      (c) => c.connectionId === sarvamConnectionId && c.model === "sarvam-blocked",
    );
    expect(sarvamAllowed).toMatchObject({
      toolCheck: "passed",
      allowedByPolicy: true,
      available: true,
    });
    expect(sarvamBlocked).toMatchObject({
      allowedByPolicy: false,
      available: false,
    });

    const started = (await startSession.handler(
      {
        prompt: "Review PR #12",
        purpose: "Review PR #12",
        workKey: "pr:12",
        connectionId: sarvamConnectionId,
        model: "sarvam-105b",
      },
      pmCtx(),
    )) as { status: string; sessionId: string };
    expect(started.status).toBe("started");
    const detail = server.services.sessions.detail(started.sessionId);
    expect(detail.session).toMatchObject({
      provider: "opencode",
      connectionId: sarvamConnectionId,
      model: "sarvam-105b",
    });
  });

  it("falls back to a project-policy-allowed alternative when the requested model is unavailable", async () => {
    await call("PATCH", "/settings", { providers: { agent: { provider: "fake" } } });
    // Disallow sarvam-105b? No, simulate sarvam-105b unavailable (connection dropped below verified).
    server.database.client.exec(
      `UPDATE connections SET level = 'credential_found', verified_at = NULL WHERE id = '${sarvamConnectionId}'`,
    );

    const started = (await startSession.handler(
      {
        prompt: "Review PR #14",
        purpose: "Review PR #14",
        workKey: "pr:14",
        connectionId: sarvamConnectionId,
        model: "sarvam-105b",
      },
      pmCtx(),
    )) as { status: string; sessionId: string };
    expect(started.status).toBe("started");
    const detail = server.services.sessions.detail(started.sessionId);
    expect(detail.session).toMatchObject({
      provider: "fake",
      connectionId: null,
    });
    expect(detail.startMeta?.routing?.skipped[0]).toMatchObject({
      reason: "not_verified",
    });
  });

  it("queues work when no eligible model is available and auto-resumes when the connection recovers", async () => {
    // Make Sarvam unverified AND restrict policy so only Sarvam AI is allowed (no fake fallback).
    server.database.client.exec(
      `UPDATE connections SET level = 'credential_found', verified_at = NULL WHERE id = '${sarvamConnectionId}'`,
    );
    writeFileSync(
      join(home, "data", "profiles", "project-policy.yaml"),
      [
        "version: 1",
        "name: Sarvam Only",
        "allow:",
        "  code-agent:",
        "    - source: sarvam-ai",
        '      models: ["sarvam-105b"]',
      ].join("\n"),
    );

    const queued = (await startSession.handler(
      {
        prompt: "Review PR #15",
        purpose: "Review PR #15",
        workKey: "pr:15",
        connectionId: sarvamConnectionId,
        model: "sarvam-105b",
      },
      pmCtx(),
    )) as { status: string; sessionId: string; waitingReason?: string };
    expect(queued.status).toBe("queued");
    expect(queued.waitingReason).toContain("Sarvam AI");

    const before = server.services.sessions.detail(queued.sessionId);
    expect(before.session.status).toBe("queued");

    // Connection verifies again -> Rishi auto-resumes the queued work.
    await server.services.connections.check(sarvamConnectionId);
    // Give async release microtask a tick.
    await new Promise((r) => setTimeout(r, 50));

    const after = server.services.sessions.detail(queued.sessionId);
    expect(after.session.status).not.toBe("queued");
    expect(after.session).toMatchObject({
      provider: "opencode",
      connectionId: sarvamConnectionId,
      model: "sarvam-105b",
    });
  });
});
