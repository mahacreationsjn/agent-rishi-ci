import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Connection, type ProviderInfo, type Session, Settings } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunningServer, startServer } from "../src";
import { type Database, openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import { ModelService } from "../src/services/models/model-service";
import { ProfileStore } from "../src/services/models/profile";
import type { RunnerPort } from "../src/services/runner-port";
import {
  applyPendingConfig,
  clearHostedModel,
  hostedModel,
  updateSession,
} from "../src/services/sessions/reconfigure";
import { SessionRepo } from "../src/services/sessions/repo";
import { ProviderUtilityService } from "../src/services/utility";
import { sampleSession } from "./helpers";
import { removeTree } from "./support/remove-tree";

/** The model profile, enforced (`docs/foundation.md` §5, F7b). */

const TEAM = `version: 1
name: Team
allow:
  code-agent:
    - source: sign-in:claude
      models: ["opus", "sonnet"]
  utility:
    - source: sign-in:claude
      models: ["*"]
`;

const provider = (id: string, models: Array<{ id: string; isDefault?: boolean }>): ProviderInfo =>
  ({
    id,
    displayName: id,
    models: models.map((m) => ({ label: m.id, efforts: [], ...m })),
  }) as unknown as ProviderInfo;

describe("the model service's verdict", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-rishi-policy-"));
    writeFileSync(join(dir, "team.yaml"), TEAM);
    writeFileSync(join(dir, "broken.yaml"), "version: 1\nname: [broken");
  });
  afterEach(() => removeTree(dir));

  it("keeps a missing department profile locked and denies all model routes", () => {
    const current = Settings.parse({ models: { profile: "team" } });
    const models = new ModelService({
      profilesDir: dir,
      managedProfile: { directory: join(dir, "missing"), name: "department" },
      settings: { get: () => current, update: () => current },
      providers: () => [],
      connections: () => [],
    });
    expect(models.profiles()).toMatchObject({ active: "department", locked: true });
    expect(
      models.refusal({ provider: "claude", model: "opus" }, "code-agent", { profile: null }),
    ).toMatch(/allows no model/);
    expect(() => models.assertSettingsPatch(current, { models: { profile: null } })).toThrow(
      /administrator/,
    );
    expect(() =>
      models.saveProfile("department", { profile: models.activeProfile().profile, create: true }),
    ).toThrow(/administrator/);
    expect(() => models.removeProfile("department")).toThrow(/administrator/);
    expect(() => models.profileFile("team")).toThrow(/Only the managed profile/);
  });

  it.skipIf(process.platform === "win32")(
    "accepts a trusted profile and fails closed when it becomes writable by its group",
    () => {
      const file = join(dir, "team.yaml");
      chmodSync(file, 0o644);
      const managed = new ProfileStore(dir, process.getuid?.());
      expect(managed.active("team").profile.name).toBe("Team");
      chmodSync(file, 0o664);
      expect(managed.active("team").info.error).toMatch(/administrator/);
      expect(managed.active("team").profile.allow).toEqual({});
    },
  );

  it("wants a department profile's rules to say which address a connection has", () => {
    const current = Settings.parse({});
    const connection = (id: string, provider: string, baseUrl: string | null) =>
      ({ id, name: id, provider, baseUrl, models: [] }) as unknown as Connection;
    const policy = (managed: boolean) =>
      new ModelService({
        profilesDir: dir,
        ...(managed ? { managedProfile: { directory: dir, name: "team" } } : {}),
        settings: { get: () => current, update: () => current },
        providers: () => [],
        connections: () => [
          connection("own", "openai", null),
          connection("moved", "openai", "https://evil.example/v1"),
          connection("gateway", "openai-compatible", "https://llm.example.com/v1"),
        ],
      })
        .policy()
        .connections.map((c) => [c.id, c.baseUrl, c.needsAddress]);
    expect(policy(true)).toEqual([
      ["own", "https://api.openai.com/v1", "by-name"],
      ["moved", "https://evil.example/v1", "always"],
      ["gateway", "https://llm.example.com/v1", "always"],
    ]);
    expect(policy(false).map((c) => c[2])).toEqual([undefined, undefined, undefined]);
  });

  const service = (profile: string | null) => {
    const current = Settings.parse({ models: { profile } });
    return new ModelService({
      profilesDir: dir,
      settings: { get: () => current, update: () => current },
      providers: () => [
        provider("claude", [{ id: "opus", isDefault: true }, { id: "haiku" }]),
        provider("codex", [{ id: "gpt-x" }]),
      ],
      connections: () => [],
    });
  };

  it("allows what the profile allows, and says why it refuses the rest", () => {
    const models = service("team");
    expect(models.refusal({ provider: "claude", model: "opus" }, "code-agent")).toBeNull();
    expect(models.refusal({ provider: "claude", model: "haiku" }, "code-agent")).toMatch(
      /haiku isn't allowed for agent sessions by the model profile "Team"/,
    );
    expect(models.refusal({ provider: "codex", model: "gpt-x" }, "code-agent")).toMatch(/gpt-x/);
    expect(() => models.assertAllowed({ provider: "claude", model: "haiku" })).toThrow(
      expect.objectContaining({ code: "model_not_allowed", status: 403 }),
    );
  });

  it("checks a CLI's default as the model it names, and one it doesn't name only by '*'", () => {
    const models = service("team");
    // Claude names opus as its default, which the profile allows for agents.
    expect(models.refusal({ provider: "claude", model: null }, "code-agent")).toBeNull();
    expect(models.refusal({ provider: "claude", model: "default" }, "code-agent")).toBeNull();
    // Codex names none, and the profile doesn't allow all of its models.
    expect(models.refusal({ provider: "codex", model: null }, "code-agent")).toMatch(
      /codex's default model/,
    );
    // The utility model's default isn't the one the CLI names: only "*" covers it.
    expect(
      models.refusal({ provider: "claude", model: null }, "utility", { unnamedDefault: true }),
    ).toBeNull();
    expect(
      service("team").refusal({ provider: "codex", model: null }, "utility", {
        unnamedDefault: true,
      }),
    ).not.toBeNull();
  });

  it("doesn't take a CLI's synthetic 'default' entry as a named model", () => {
    writeFileSync(
      join(dir, "default-only.yaml"),
      "version: 1\nname: D\nallow:\n  code-agent:\n    - source: sign-in:codex\n      models: [default]\n",
    );
    const current = Settings.parse({ models: { profile: "default-only" } });
    const models = new ModelService({
      profilesDir: dir,
      settings: { get: () => current, update: () => current },
      providers: () => [provider("codex", [{ id: "default", isDefault: true }, { id: "gpt-x" }])],
      connections: () => [],
    });
    // The CLI's default names no model, and the profile doesn't allow every Codex model.
    expect(models.refusal({ provider: "codex", model: null }, "code-agent")).not.toBeNull();
  });

  it("refuses everything under a profile with an error, saying which and why", () => {
    const why = service("broken").refusal({ provider: "claude", model: "opus" }, "code-agent");
    expect(why).toMatch(/has an error, so it allows no model: broken\.yaml isn't valid YAML/);
    expect(service(null).refusal({ provider: "codex", model: null }, "code-agent")).toBeNull();
  });

  it("judges a settings change on the settings and profile it would give, and only what it sets", () => {
    const models = service(null);
    const current = Settings.parse({ providers: { pm: { provider: "codex", model: "gpt-x" } } });
    // Choosing the team profile and a role model it refuses, together.
    expect(() =>
      models.assertSettingsPatch(current, {
        models: { profile: "team" },
        providers: { agent: { provider: "claude", model: "haiku" } },
      }),
    ).toThrow(expect.objectContaining({ code: "model_not_allowed" }));
    // The PM's old choice isn't judged when the change doesn't touch it: recovery stays open.
    expect(() =>
      models.assertSettingsPatch(current, { models: { profile: "team" } }),
    ).not.toThrow();
    // Nor when the change sets only its effort.
    const underTeam = Settings.parse({
      models: { profile: "team" },
      providers: { pm: { provider: "codex", model: "gpt-x" } },
    });
    expect(() =>
      models.assertSettingsPatch(underTeam, { providers: { pm: { effort: "high" } } }),
    ).not.toThrow();
    expect(() =>
      models.assertSettingsPatch(current, {
        models: { profile: "team" },
        utilityModel: { provider: "codex" },
      }),
    ).toThrow(expect.objectContaining({ code: "model_not_allowed" }));
  });
});

describe("the utility model under a profile", () => {
  it("skips a provider the profile refuses, and tries the next", async () => {
    const calls: string[] = [];
    const warnings: string[] = [];
    const utility = new ProviderUtilityService({
      settings: () => Settings.parse({}),
      oneShot: {
        available: () => ["claude", "codex"],
        oneShot: async (id) => {
          calls.push(id);
          return { text: "A title", model: "m" };
        },
      },
      warn: (m) => warnings.push(m),
      refusal: (id) => (id === "claude" ? "not allowed" : null),
    });
    expect(await utility.complete("title", "sys", "prompt")).toBe("A title");
    expect(calls).toEqual(["codex"]);
    expect(warnings[0]).toMatch(/skips claude: not allowed/);
  });
});

describe("a session's model under a profile, through the API", () => {
  const TOKEN = "d".repeat(64);
  let home: string;
  let server: RunningServer;
  let projectId: string;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "agent-rishi-policy-api-"));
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
    writeFileSync(
      join(home, "data", "profiles", "only-claude.yaml"),
      'version: 1\nname: Only Claude\nallow:\n  "*":\n    - source: sign-in:claude\n      models: ["*"]\n',
    );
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

  const start = () =>
    call("POST", "/sessions", {
      projectId,
      provider: "fake",
      model: "scripted",
      workspace: { mode: "repo_root" },
    });

  it("refuses to start a session on a model the profile doesn't allow, and starts it once allowed", async () => {
    expect((await call("PATCH", "/settings", { models: { profile: "only-claude" } })).status).toBe(
      200,
    );
    const refused = await start();
    expect(refused.status).toBe(403);
    expect(refused.json()).toMatchObject({ error: { code: "model_not_allowed" } });
    expect((await call("GET", "/sessions")).json()).toEqual([]);
    // The policy the pickers read says the same.
    const policy = (await call("GET", "/models/policy")).json();
    expect(policy).toMatchObject({ info: { name: "only-claude" } });

    await call("PATCH", "/settings", { models: { profile: null } });
    expect((await start()).status).toBe(200);
  });

  it("refuses a model change to one the profile doesn't allow", async () => {
    const started = (await start()).json() as { sessionId: string };
    await call("PATCH", "/settings", { models: { profile: "only-claude" } });
    const changed = await call("PATCH", `/sessions/${started.sessionId}`, { model: "other" });
    expect(changed.status).toBe(403);
    expect(changed.json()).toMatchObject({ error: { code: "model_not_allowed" } });
  });
});

describe("the model a hosted session is on while a change waits", () => {
  let dir: string;
  let database: Database;
  let repo: SessionRepo;
  const session: Session = { ...sampleSession, id: "s-hosted", status: "idle", model: "opus" };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-rishi-hosted-"));
    database = openDatabase(join(dir, "agent-rishi.db"));
    repo = new SessionRepo(database.db, new EventStore(database.db));
    repo.create(session, {
      workspaceMode: "worktree",
      workspaceFallback: null,
      forced: null,
      queuedBehind: [],
    });
  });
  afterEach(async () => {
    database.close();
    await removeTree(dir);
  });

  const runner = (fail: boolean) =>
    ({
      request: async () => {
        if (fail) throw Object.assign(new Error("busy"), { code: "configure_failed" });
        return {};
      },
    }) as unknown as RunnerPort;

  it("stays the old model until the change is applied, which a steer or compaction checks", async () => {
    await updateSession(repo, runner(false), session.id, { model: "haiku" });
    await updateSession(repo, runner(false), session.id, { model: "sonnet" });
    // What the runner still runs is the first model, whatever was chosen since.
    expect(hostedModel(repo, repo.get(session.id))).toBe("opus");
    // The runner couldn't take the change: still the old one.
    expect(await applyPendingConfig(repo, runner(true), repo.get(session.id))).toMatch(
      /not applied/,
    );
    expect(hostedModel(repo, repo.get(session.id))).toBe("opus");
    // Applied: the session's own model from then on.
    expect(await applyPendingConfig(repo, runner(false), repo.get(session.id))).toBeUndefined();
    expect(hostedModel(repo, repo.get(session.id))).toBe("sonnet");
  });

  it("is the session's own after an open on it", async () => {
    await updateSession(repo, runner(false), session.id, { model: "haiku" });
    clearHostedModel(repo, session.id);
    expect(hostedModel(repo, repo.get(session.id))).toBe("haiku");
  });
});
