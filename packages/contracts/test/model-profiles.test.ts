import { describe, expect, it } from "vitest";
import {
  BUILT_IN_PROFILE,
  CatalogModel,
  ModelCapabilityChange,
  ModelProfile,
  ModelSource,
  ProfileFile,
  ProfileName,
  SaveProfileRequest,
} from "../src/model-profiles";
import { Settings } from "../src/settings";

describe("model profiles", () => {
  it("round-trips a profile, and the built-in one allows everything", () => {
    const profile = {
      version: 1,
      name: "Team",
      description: "Only what the team agreed on.",
      allow: {
        "code-agent": [{ source: "sign-in:claude", models: ["*"] }],
        utility: [{ source: "anthropic", models: ["*haiku*"] }],
      },
      tags: { indic: [{ source: "sarvam-ai", models: ["sarvam-*"] }] },
    };
    expect(ModelProfile.parse(JSON.parse(JSON.stringify(profile)))).toEqual(profile);
    expect(ModelProfile.parse(BUILT_IN_PROFILE)).toEqual(BUILT_IN_PROFILE);
    expect(ModelProfile.parse({ version: 1, name: "Empty" })).toMatchObject({
      allow: {},
      tags: {},
    });
  });

  it("refuses unknown keys, capabilities and sources", () => {
    const base = { version: 1, name: "P" };
    expect(() => ModelProfile.parse({ ...base, extra: 1 })).toThrow();
    expect(() => ModelProfile.parse({ ...base, allow: { flying: [] } })).toThrow();
    expect(() =>
      ModelProfile.parse({ ...base, allow: { chat: [{ source: "somewhere", models: ["*"] }] } }),
    ).toThrow();
    expect(() =>
      ModelProfile.parse({ ...base, allow: { chat: [{ source: "*", models: [] }] } }),
    ).toThrow();
    expect(() => ModelProfile.parse({ ...base, version: 2 })).toThrow();
  });

  it("names sources and profile files strictly", () => {
    expect(ModelSource.safeParse("sign-in:claude").success).toBe(true);
    expect(ModelSource.safeParse(`connection:con_${"a".repeat(32)}`).success).toBe(true);
    expect(ModelSource.safeParse("connection:My Server").success).toBe(false);
    expect(ProfileName.safeParse("team-a_1").success).toBe(true);
    for (const bad of ["../x", "Team", "a/b", "", ".hidden"]) {
      expect(ProfileName.safeParse(bad).success).toBe(false);
    }
  });

  it("round-trips a catalog model and an owner's change", () => {
    const model = {
      source: "sign-in:codex",
      sourceLabel: "Codex sign-in",
      model: "m-1",
      name: null,
      capabilities: ["code-agent", "chat"],
      origins: { "code-agent": ["probe"], chat: ["owner"] },
      removed: ["utility"],
      allowed: ["code-agent"],
    };
    expect(CatalogModel.parse(JSON.parse(JSON.stringify(model)))).toEqual(model);
    const change = { source: "sign-in:codex", model: "m-1", add: ["chat"], remove: [] };
    expect(ModelCapabilityChange.parse(change)).toEqual(change);
  });

  it("keeps settings loading when a profile name or a change is wrong, to fail closed later", () => {
    const settings = Settings.parse({
      models: {
        profile: "../../etc/passwd",
        capabilities: [{ source: "nowhere", model: "m", add: ["flying"], remove: [] }],
      },
    });
    expect(settings.models.profile).toBe("../../etc/passwd");
    expect(settings.models.capabilities).toHaveLength(1);
    expect(Settings.parse({}).models).toMatchObject({ profile: null, capabilities: [] });
  });
});

describe("the profile editor's messages", () => {
  it("round-trip a profile file and a save", () => {
    const file = {
      name: "team",
      profile: BUILT_IN_PROFILE,
      error: null,
      text: "version: 1\n",
      digest: "abc",
    };
    expect(ProfileFile.parse(JSON.parse(JSON.stringify(file)))).toEqual(file);
    expect(SaveProfileRequest.parse({ profile: BUILT_IN_PROFILE })).toEqual({
      profile: BUILT_IN_PROFILE,
      create: false,
    });
    expect(() => SaveProfileRequest.parse({ profile: BUILT_IN_PROFILE, other: 1 })).toThrow();
    expect(() => ProfileFile.parse({ ...file, name: "../x" })).toThrow();
  });
});

describe("model patterns", () => {
  it("have no spaces or commas, so a list of them reads back as written", () => {
    const rule = (models: string[]) => ({
      version: 1,
      name: "P",
      allow: { chat: [{ source: "*", models }] },
    });
    expect(ModelProfile.safeParse(rule(["sarvam-*", "gpt-?"])).success).toBe(true);
    expect(ModelProfile.safeParse(rule(["a,b"])).success).toBe(false);
    expect(ModelProfile.safeParse(rule(["a b"])).success).toBe(false);
  });
});
