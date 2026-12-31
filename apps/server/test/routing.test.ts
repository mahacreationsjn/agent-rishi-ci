import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Connection, type ProviderInfo, Settings } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunningServer, startServer } from "../src";
import { fallbackProvider } from "../src/mcp/tools/shared/provider-choices";
import type { AppServices } from "../src/services/container";
import { RoutingService } from "../src/services/models/routing";
import { ProviderUtilityService } from "../src/services/utility";
import { removeTree } from "./support/remove-tree";

/** Routing (`docs/foundation.md` §6, F8a). */

const CON = `con_${"a".repeat(32)}`;
const provider = (id: string): ProviderInfo =>
  ({
    id,
    displayName: id === "claude" ? "Claude Code" : id,
    models: [],
  }) as unknown as ProviderInfo;
const connection = (over: Partial<Connection> = {}): Connection =>
  ({
    id: CON,
    name: "Sarvam",
    provider: "sarvam-ai",
    level: "verified",
    models: [{ id: "sarvam-105b", name: null, manual: false, toolCheck: null }],
    ...over,
  }) as unknown as Connection;

function service(
  routing: Record<string, unknown[]>,
  over: {
    connections?: Connection[];
    refuse?: (model: string | null) => boolean;
    runnable?: (p: string) => { runnable: boolean; reason: string | null; until: string | null };
  } = {},
) {
  return new RoutingService({
    settings: () => Settings.parse({ routing }),
    providers: () => [provider("claude"), provider("codex"), provider("opencode")],
    connected: () => true,
    connections: () => over.connections ?? [connection()],
    refusal: (t) => (over.refuse?.(t.model ?? null) ? "not allowed by the profile" : null),
    runnable: over.runnable,
  });
}

describe("the routing service", () => {
  it("routes nothing for an empty list", () => {
    expect(service({}).route("agent")).toBeNull();
  });

  it("takes the first usable choice, keeping why each before it was passed over", () => {
    const routed = service(
      {
        agent: [
          { source: "sign-in:gemini", model: null },
          { source: "sign-in:claude", model: "opus" },
          { source: `connection:${CON}`, model: "missing" },
          { source: "sign-in:codex", model: "gpt-x" },
          { source: `connection:${CON}`, model: "sarvam-105b" },
        ],
      },
      {
        runnable: (p) =>
          p === "claude"
            ? { runnable: false, reason: "at its usage limit", until: "2026-11-29T14:00:00.000Z" }
            : { runnable: true, reason: null, until: null },
        refuse: (m) => m === "gpt-x",
      },
    ).route("agent");
    expect(routed?.target).toEqual({
      provider: "opencode",
      model: "sarvam-105b",
      connectionId: CON,
    });
    expect(routed?.route.chosen).toMatchObject({ label: "Sarvam", model: "sarvam-105b" });
    expect(routed?.route.skipped.map((s) => [s.reason, s.until])).toEqual([
      ["gone", null],
      ["usage_limit", "2026-11-29T14:00:00.000Z"],
      ["not_listed", null],
      ["not_allowed", null],
    ]);
  });

  it("passes over a connection that isn't verified, or whose model failed the tool-call check", () => {
    const failed = connection({
      models: [
        {
          id: "sarvam-105b",
          name: null,
          manual: false,
          toolCheck: { at: "2026-11-29T00:00:00.000Z", result: "failed", message: "no call" },
        },
      ],
    });
    const list = {
      agent: [
        { source: `connection:${CON}`, model: "sarvam-105b" },
        { source: "sign-in:claude", model: null },
      ],
    };
    expect(service(list, { connections: [failed] }).route("agent")?.route.skipped[0]?.reason).toBe(
      "tool_check_failed",
    );
    const unverified = connection({ level: "credential_found" });
    expect(
      service(list, { connections: [unverified] }).route("agent")?.route.skipped[0]?.reason,
    ).toBe("not_verified");
  });

  it("passes over what the start itself would refuse, and refuses when nothing is left", () => {
    const routing = service({ pm: [{ source: "sign-in:claude", model: null }] });
    expect(() => routing.route("pm", () => "Claude Code can't enforce Read-only")).toThrow(
      expect.objectContaining({
        code: "no_route",
        message: expect.stringMatching(
          /PM's routing choices.*Claude Code sign-in: Claude Code can't enforce Read-only/,
        ),
      }),
    );
  });

  it("leaves a connection out of the utility model's list: it runs on a CLI's own sign-in", () => {
    const all = service({
      utility: [
        { source: `connection:${CON}`, model: "sarvam-105b" },
        { source: "sign-in:codex", model: null },
      ],
    }).candidates("utility");
    expect(all.map((c) => ("reason" in c ? c.reason : c.target.provider))).toEqual([
      "unsupported",
      "codex",
    ]);
  });
});

describe("the utility model on its routing list", () => {
  it("tries the list in order, with each model, and logs what it passed over", async () => {
    const calls: Array<[string, string | undefined]> = [];
    const warnings: string[] = [];
    const utility = new ProviderUtilityService({
      settings: () => Settings.parse({}),
      oneShot: {
        available: () => ["claude", "codex"],
        oneShot: async (id, req) => {
          calls.push([id, req.model]);
          return { text: id === "codex" ? "A title" : "", model: req.model ?? "" };
        },
      },
      warn: (m) => warnings.push(m),
      routes: () => ({
        candidates: [{ provider: "claude", model: "haiku" }, { provider: "codex" }],
        skipped: ["Sarvam: The utility model runs only on a CLI's own sign-in for now"],
      }),
    });
    expect(await utility.complete("title", "sys", "prompt")).toBe("A title");
    expect(calls).toEqual([
      ["claude", "haiku"],
      ["codex", undefined],
    ]);
    expect(warnings[0]).toMatch(/skips Sarvam/);
  });
});

describe("a PM's start_session under a routing list", () => {
  it("names no provider, so the session service routes it", async () => {
    const services = {
      factory: {
        providerChoices: async () => [{ id: "claude", name: "Claude Code", runnable: true }],
      },
      settings: {
        get: () =>
          Settings.parse({ routing: { agent: [{ source: "sign-in:claude", model: null }] } }),
      },
    } as unknown as AppServices;
    expect(await fallbackProvider(services, { defaultProvider: null, path: "/x" })).toBeUndefined();
  });
});

describe("a start left to settings, through the API", () => {
  const TOKEN = "e".repeat(64);
  let home: string;
  let server: RunningServer;
  let projectId: string;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "agent-rishi-routing-"));
    mkdirSync(join(home, "work", "app"), { recursive: true });
    server = await startServer({
      port: 0,
      dataDir: join(home, "data"),
      token: TOKEN,
      runner: false,
      secrets: "memory",
      checkSetupOnStart: false,
      enableFakeProvider: true,
      userHome: join(home, "user"),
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
  const start = (extra: Record<string, unknown> = {}) =>
    call("POST", "/sessions", { projectId, workspace: { mode: "repo_root" }, ...extra });

  it("takes the list's first usable choice exactly, and keeps why it passed others over", async () => {
    // The role's own default names another model: a routed CLI default never becomes it.
    await call("PATCH", "/settings", {
      providers: { agent: { provider: "fake", model: "role-model" } },
      routing: {
        agent: [
          { source: `connection:${CON}`, model: "gone-model" },
          { source: "sign-in:fake", model: null },
        ],
      },
    });
    const started = (await start()).json() as { sessionId: string };
    const detail = (await call("GET", `/sessions/${started.sessionId}`)).json() as {
      session: { provider: string; model: string | null };
      startMeta: { routing: { chosen: { source: string }; skipped: Array<{ reason: string }> } };
    };
    expect(detail.session).toMatchObject({ provider: "fake", model: null });
    expect(detail.startMeta.routing.chosen.source).toBe("sign-in:fake");
    expect(detail.startMeta.routing.skipped.map((s) => s.reason)).toEqual(["gone"]);
  });

  it("leaves a start that names its own choice alone", async () => {
    await call("PATCH", "/settings", {
      routing: { agent: [{ source: `connection:${CON}`, model: "gone-model" }] },
    });
    // The list can't be used, but this start names its provider and model.
    const started = await start({ provider: "fake", model: "scripted" });
    expect(started.status).toBe(200);
    // Left to settings, it can't start, and says why.
    const refused = await start();
    expect(refused.status).toBe(409);
    expect(refused.json()).toMatchObject({ error: { code: "no_route" } });
  });

  it("refuses a routing change that isn't valid, keeping every list as it was", async () => {
    const list = [{ source: "sign-in:fake", model: null }];
    await call("PATCH", "/settings", { routing: { agent: list, pm: list } });
    for (const routing of [
      { agent: [{ source: `connection:${CON}`, model: null }] },
      null,
      [],
      42,
      { robots: [] },
    ]) {
      const bad = await call("PATCH", "/settings", { routing });
      expect(bad.status, JSON.stringify(routing)).toBe(400);
      expect(bad.json()).toMatchObject({ error: { code: "invalid_routing" } });
    }
    const settings = (await call("GET", "/settings")).json() as {
      routing: { agent: unknown[]; pm: unknown[] };
    };
    expect(settings.routing).toMatchObject({ agent: list, pm: list });
  });

  it("runs a routed start on the CLI's own effort, not one asked for another", async () => {
    await call("PATCH", "/settings", {
      routing: { agent: [{ source: "sign-in:fake", model: null }] },
    });
    const started = (await start({ effort: "high" })).json() as { sessionId: string };
    const detail = (await call("GET", `/sessions/${started.sessionId}`)).json() as {
      session: { effort: string | null };
    };
    expect(detail.session.effort).toBeNull();
  });
});
