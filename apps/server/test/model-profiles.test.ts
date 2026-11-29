import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Capability,
  type Connection,
  INVALID_PROFILE,
  type ModelCatalog,
  type ProviderInfo,
  Settings,
  type Settings as SettingsType,
} from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCatalog } from "../src/services/models/catalog";
import { ModelService } from "../src/services/models/model-service";
import {
  MAX_PROFILE_BYTES,
  modelMatches,
  ProfileStore,
  parseProfile,
  sourceMatches,
} from "../src/services/models/profile";
import { SettingsStore } from "../src/settings-store";

/** Model profiles and the model catalog (`docs/foundation.md` §5). */

let dir: string;
let profiles: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-profiles-"));
  profiles = join(dir, "profiles");
  mkdirSync(profiles);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const write = (name: string, text: string) => writeFileSync(join(profiles, name), text);

const TEAM = `version: 1
name: Team
description: Only what the team agreed on.
allow:
  code-agent:
    - source: sign-in:claude
      models: ["*"]
    - source: sarvam-ai
      models: ["sarvam-*"]
  utility:
    - source: "*"
      models: ["*haiku*"]
tags:
  indic:
    - source: sarvam-ai
      models: ["sarvam-*"]
`;

const provider = (id: string, models: string[]): ProviderInfo =>
  ({
    id,
    displayName: id === "claude" ? "Claude Code" : "Codex",
    models: models.map((m) => ({ id: m, label: m, efforts: [] })),
  }) as unknown as ProviderInfo;

const connection = (id: string, name: string, over: Partial<Connection>): Connection =>
  ({
    id: `con_${id.repeat(32)}`,
    name,
    provider: "sarvam-ai",
    models: [],
    ...over,
  }) as unknown as Connection;

describe("a profile file", () => {
  it("is read by its name, and a valid one is used as written", () => {
    write("team.yaml", TEAM);
    const store = new ProfileStore(profiles);
    const team = store.active("team");
    expect(team.info).toEqual({
      name: "team",
      label: "Team",
      description: "Only what the team agreed on.",
      error: null,
    });
    expect(team.profile.allow["code-agent"]).toHaveLength(2);
    expect(store.active(null).info.name).toBeNull();
    expect(store.list().map((p) => p.name)).toEqual(["team"]);
  });

  it("allows nothing, and says why, when it is missing, invalid, too large or a link", () => {
    write("bad-yaml.yaml", "version: 1\nname: [unclosed");
    write("bad-shape.yaml", "version: 1\nname: X\nallow:\n  flying: []\n");
    write("dupe.yaml", "version: 1\nname: A\nname: B\n");
    write("huge.yaml", `version: 1\nname: Huge\ndescription: "${"x".repeat(MAX_PROFILE_BYTES)}"\n`);
    write("real.yaml", TEAM);
    symlinkSync(join(profiles, "real.yaml"), join(profiles, "linked.yaml"));
    const store = new ProfileStore(profiles);
    const cases: Array<[string, RegExp]> = [
      ["missing", /isn't in the profiles folder/],
      ["bad-yaml", /isn't valid YAML/],
      ["bad-shape", /isn't a valid profile at allow/],
      ["dupe", /isn't valid YAML/],
      ["huge", /larger than 256 KB/],
      ["linked", /is a link/],
      ["../real", /isn't a profile file name/],
      ["Team", /isn't a profile file name/],
    ];
    for (const [name, why] of cases) {
      const loaded = store.active(name);
      expect(loaded.info.error, name).toMatch(why);
      expect(loaded.profile.allow, name).toEqual({});
      expect(loaded.profile.tags, name).toEqual({});
    }
  });

  it("is read again when its content changes, and fails closed once it breaks or goes", () => {
    write("team.yaml", TEAM);
    const store = new ProfileStore(profiles);
    expect(store.active("team").info.error).toBeNull();
    write("team.yaml", TEAM.replace("name: Team", "name: Renamed"));
    expect(store.active("team").info.label).toBe("Renamed");
    write("team.yaml", "not: [valid");
    expect(store.active("team").info.error).toMatch(/isn't valid YAML/);
    rmSync(join(profiles, "team.yaml"));
    expect(store.active("team").info.error).toMatch(/isn't in the profiles folder/);
  });

  it("limits YAML aliases, even in a profile that would otherwise be valid", () => {
    // 60 uses of one rule: a valid profile (200 rules are allowed) but for the alias limit.
    const refs = Array.from({ length: 60 }, () => "*r").join(", ");
    const text = [
      "version: 1",
      "name: Many",
      "allow:",
      '  chat: [&r {source: "*", models: ["m"]}]',
      `  utility: [${refs}]`,
    ].join("\n");
    expect(parseProfile(text, "many.yaml")).toEqual({
      error: expect.stringMatching(/many\.yaml isn't valid YAML: .*alias/i),
    });
    const fewer = text.replace(refs, "*r, *r");
    expect(parseProfile(fewer, "few.yaml")).toHaveProperty("profile");
  });

  it("names the right file when two hold the same broken text", () => {
    write("one.yaml", "version: 1\nname: [broken");
    write("two.yaml", "version: 1\nname: [broken");
    const store = new ProfileStore(profiles);
    expect(store.active("one").info.error).toMatch(/^one\.yaml/);
    expect(store.active("two").info.error).toMatch(/^two\.yaml/);
  });

  it("reads nothing from a profiles folder that is a link", () => {
    const real = join(dir, "elsewhere");
    mkdirSync(real);
    writeFileSync(join(real, "team.yaml"), TEAM);
    rmSync(profiles, { recursive: true });
    symlinkSync(real, profiles);
    expect(new ProfileStore(profiles).active("team").info.error).toMatch(
      /is a link or not a folder/,
    );
  });
});

describe("matching a rule", () => {
  it("treats only * and ? as wildcards, and ignores case", () => {
    expect(modelMatches("sarvam-*", "Sarvam-105B")).toBe(true);
    expect(modelMatches("gpt-?", "gpt-5")).toBe(true);
    expect(modelMatches("gpt-?", "gpt-55")).toBe(false);
    expect(modelMatches("a.b", "axb")).toBe(false);
    expect(modelMatches("(x)+[y]", "(x)+[y]")).toBe(true);
    expect(modelMatches("org/model:7b", "org/model:7b")).toBe(true);
    expect(modelMatches("x|y", "x")).toBe(false);
    expect(modelMatches("*", "")).toBe(true);
    expect(modelMatches("a*b*c", "aXbYc")).toBe(true);
    expect(modelMatches("a*b*c", "aXbYd")).toBe(false);
  });

  it("stays quick on a long near miss that would make a regular expression backtrack", () => {
    const pattern = `${"a*".repeat(30)}b`;
    const id = "a".repeat(200);
    // Finishes at once (the two-pointer match), where `^(a.*){30}b$` would not.
    expect(modelMatches(pattern, id)).toBe(false);
    expect(modelMatches(pattern, `${id}b`)).toBe(true);
  });

  it("matches sources by kind, CLI, provider and unique connection name", () => {
    const signIn = { kind: "sign-in", id: "claude" } as const;
    const conn = {
      kind: "connection",
      id: "con_1",
      provider: "sarvam-ai",
      uniqueName: "Sarvam",
    } as const;
    expect(sourceMatches("*", signIn)).toBe(true);
    expect(sourceMatches("sign-in", signIn)).toBe(true);
    expect(sourceMatches("sign-in", conn)).toBe(false);
    expect(sourceMatches("sign-in:claude", signIn)).toBe(true);
    expect(sourceMatches("sign-in:codex", signIn)).toBe(false);
    expect(sourceMatches("sarvam-ai", conn)).toBe(true);
    expect(sourceMatches("anthropic", conn)).toBe(false);
    expect(sourceMatches("connection:Sarvam", conn)).toBe(true);
    expect(sourceMatches("connection:Sarvam", { ...conn, uniqueName: undefined })).toBe(false);
  });
});

describe("the model catalog", () => {
  const settings = (over: Partial<SettingsType["models"]> = {}) =>
    Settings.parse({ models: { ...over } });

  it("gives capabilities from probing, the profile and the owner, and says what is allowed", () => {
    write("team.yaml", TEAM);
    const store = new ProfileStore(profiles);
    const catalog = buildCatalog({
      providers: [provider("claude", ["opus", "haiku"]), provider("codex", ["gpt-x"])],
      connections: [
        connection("a", "Sarvam", {
          models: [
            {
              id: "sarvam-105b",
              name: null,
              manual: false,
              toolCheck: { at: "2026-11-29T00:00:00.000Z", result: "passed", message: "ok" },
            },
            { id: "embed", name: null, manual: false, toolCheck: null },
          ],
        }),
      ],
      settings: settings({
        custom: { claude: [{ id: "own-model" }] },
        capabilities: [
          { source: "sign-in:claude", model: "opus", add: ["reasoning"], remove: [] },
          { source: "sign-in:claude", model: "haiku", add: [], remove: ["code-agent"] },
          { source: "nowhere", model: "x", add: ["flying"], remove: [] },
        ],
      }),
      profile: store.active("team"),
    });
    const find = (source: string, model: string) =>
      catalog.models.find((m) => m.source === source && m.model === model);
    expect(find("sign-in:claude", "opus")).toMatchObject({
      capabilities: ["code-agent", "reasoning"],
      origins: { "code-agent": ["probe"], reasoning: ["owner"] },
      allowed: ["code-agent"],
    });
    expect(find("sign-in:claude", "haiku")).toMatchObject({
      capabilities: [],
      removed: ["code-agent"],
      allowed: ["code-agent", "utility"],
    });
    // A CLI's model added by hand in the picker is one of its models too.
    expect(find("sign-in:claude", "own-model")).toMatchObject({ capabilities: ["code-agent"] });
    // Codex isn't in the team's profile at all.
    expect(find("sign-in:codex", "gpt-x")).toMatchObject({ allowed: [] });
    const sarvam = `connection:con_${"a".repeat(32)}`;
    expect(find(sarvam, "sarvam-105b")).toMatchObject({
      capabilities: ["code-agent", "indic"],
      origins: { "code-agent": ["probe"], indic: ["profile"] },
      allowed: ["code-agent"],
    });
    // A model that didn't pass the tool-call check isn't a code agent by probing.
    expect(find(sarvam, "embed")).toMatchObject({ capabilities: [], allowed: [] });
    expect(catalog.profile.name).toBe("team");
    expect(catalog.warnings).toEqual([]);
  });

  it("allows everything under the built-in profile, and nothing under a broken one", () => {
    const store = new ProfileStore(profiles);
    const input = {
      providers: [provider("claude", ["opus"])],
      connections: [],
      settings: settings(),
    };
    expect(buildCatalog({ ...input, profile: store.active(null) }).models[0]?.allowed).toHaveLength(
      8,
    );
    const broken = buildCatalog({ ...input, profile: store.active("missing") });
    expect(broken.models[0]?.allowed).toEqual([]);
    expect(broken.profile.error).toMatch(/isn't in the profiles folder/);
  });

  it("matches no connection by a name two connections share, and warns", () => {
    write(
      "named.yaml",
      'version: 1\nname: Named\nallow:\n  "*":\n    - source: "connection:Shared"\n      models: ["*"]\n',
    );
    const store = new ProfileStore(profiles);
    const m = [{ id: "m", name: null, manual: false, toolCheck: null }];
    const catalog = buildCatalog({
      providers: [],
      connections: [
        connection("a", "Shared", { models: m }),
        connection("b", "Shared", { models: m }),
      ],
      settings: settings(),
      profile: store.active("named"),
    });
    expect(catalog.models.every((x) => x.allowed.length === 0)).toBe(true);
    expect(catalog.warnings[0]).toMatch(/connection:Shared" matches none/);
  });
});

describe("the owner's capability toggles", () => {
  function service(profileName: string | null = null) {
    let current = Settings.parse({ models: { profile: profileName } });
    const events: SettingsType[] = [];
    const models = new ModelService({
      profilesDir: profiles,
      settings: {
        get: () => current,
        update: (patch) => {
          current = Settings.parse({ ...current, models: { ...current.models, ...patch.models } });
          return current;
        },
      },
      providers: () => [provider("claude", ["opus", "haiku"])],
      connections: () => [],
      onSettingsChanged: (s) => events.push(s),
    });
    const set = (model: string, capability: Capability, enabled: boolean) =>
      models.setCapability({ source: "sign-in:claude", model, capability, enabled });
    return { models, set, events, settings: () => current };
  }
  const find = (c: ModelCatalog, model: string) => c.models.find((m) => m.model === model);

  it("keeps toggles of different capabilities and models, in one step each", () => {
    const { set, events, settings } = service();
    set("opus", "chat", true);
    set("opus", "reasoning", true);
    const last = set("haiku", "code-agent", false);
    expect(settings().models.capabilities).toEqual([
      { source: "sign-in:claude", model: "opus", add: ["chat", "reasoning"], remove: [] },
      { source: "sign-in:claude", model: "haiku", add: [], remove: ["code-agent"] },
    ]);
    expect(find(last, "haiku")).toMatchObject({ capabilities: [], removed: ["code-agent"] });
    expect(events).toHaveLength(3);
  });

  it("leaves nothing behind when a toggle goes back to what probing or the profile gives", () => {
    write(
      "tags.yaml",
      'version: 1\nname: Tags\ntags:\n  chat:\n    - source: "*"\n      models: ["opus"]\n',
    );
    const { set, settings } = service("tags");
    set("opus", "code-agent", false);
    set("opus", "code-agent", true);
    set("opus", "chat", false);
    const back = set("opus", "chat", true);
    expect(settings().models.capabilities).toEqual([]);
    expect(find(back, "opus")).toMatchObject({
      capabilities: ["code-agent", "chat"],
      origins: { "code-agent": ["probe"], chat: ["profile"] },
    });
  });

  it("doesn't pin what a profile gave, so another profile without it drops it", () => {
    write(
      "tags.yaml",
      'version: 1\nname: Tags\ntags:\n  chat:\n    - source: "*"\n      models: ["opus"]\n',
    );
    const { models, set, settings } = service("tags");
    set("opus", "chat", false);
    set("opus", "chat", true);
    settings().models.profile = null;
    expect(find(models.catalog(), "opus")?.capabilities).toEqual(["code-agent"]);
  });
});

describe("the settings file", () => {
  it("keeps every other setting when the model fields are wrong, and fails the profile closed", () => {
    const file = join(dir, "settings.json");
    writeFileSync(
      file,
      JSON.stringify({
        appearance: { theme: "light" },
        models: {
          favorites: [{ provider: "claude", model: "opus" }],
          profile: 42,
          capabilities: [null, { source: "x" }],
        },
      }),
    );
    const store = new SettingsStore(file);
    expect(store.reset).toBeNull();
    expect(store.get().appearance.theme).toBe("light");
    const loaded = store.get();
    expect(loaded.models.favorites).toEqual([{ provider: "claude", model: "opus" }]);
    expect(loaded.models.profile).toBe(INVALID_PROFILE);
    expect(new ProfileStore(profiles).active(loaded.models.profile).info.error).toMatch(
      /isn't a profile file name/,
    );
    // A bad entry among the owner's changes is left out where they are used.
    const catalog = buildCatalog({
      providers: [provider("claude", ["opus"])],
      connections: [],
      settings: loaded,
      profile: new ProfileStore(profiles).active(null),
    });
    expect(catalog.models[0]?.removed).toEqual([]);
  });
});
