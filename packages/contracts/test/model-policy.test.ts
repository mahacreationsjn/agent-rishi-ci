import { describe, expect, it } from "vitest";
import { MediaKind, mediaModelSource, mediaSourceKind } from "../src/media";
import {
  allowedFor,
  allowsEveryModel,
  connectionFacts,
  ModelPolicyResponse,
  profileAllows,
} from "../src/model-policy";
import { BUILT_IN_PROFILE, ModelProfile, ModelSource, ProfileRule } from "../src/model-profiles";

const team: ModelProfile = {
  version: 1,
  name: "Team",
  allow: {
    "code-agent": [
      { source: "sign-in:claude", models: ["opus"] },
      { source: "sarvam-ai", models: ["*"] },
    ],
  },
  tags: {},
};
const claude = { kind: "sign-in", id: "claude" } as const;
const sarvam = connectionFacts({ id: "con_1", provider: "sarvam-ai", uniqueName: "Sarvam" });

describe("evaluating a profile", () => {
  it("allows a named model by its rules, under * or the capability's own", () => {
    expect(profileAllows(team, claude, "opus", "code-agent")).toBe(true);
    expect(profileAllows(team, claude, "haiku", "code-agent")).toBe(false);
    expect(profileAllows(team, claude, "opus", "chat")).toBe(false);
    expect(allowedFor(BUILT_IN_PROFILE, claude, "anything", ["chat", "video"])).toEqual([
      "chat",
      "video",
    ]);
  });

  it("checks a default by the model the CLI names, else only by a rule for every model", () => {
    expect(profileAllows(team, claude, null, "code-agent", "opus")).toBe(true);
    expect(profileAllows(team, claude, null, "code-agent", "haiku")).toBe(false);
    expect(profileAllows(team, claude, null, "code-agent")).toBe(false);
    expect(allowsEveryModel(team, sarvam, "code-agent")).toBe(true);
    expect(profileAllows(team, sarvam, null, "code-agent")).toBe(true);
    expect(allowsEveryModel(BUILT_IN_PROFILE, claude, "utility")).toBe(true);
  });

  it("round-trips a media source and matches its specific kind, engine and model", () => {
    const source = ModelSource.parse(mediaModelSource("image", "openai"));
    const profile = ModelProfile.parse(
      JSON.parse(
        JSON.stringify({
          version: 1,
          name: "Media",
          allow: { image: [{ source, models: ["gpt-image-1"] }] },
          tags: {},
        }),
      ),
    );
    expect(profile.allow.image).toEqual([{ source, models: ["gpt-image-1"] }]);
    expect(mediaSourceKind(source)).toBe("image");
    expect(mediaSourceKind("sign-in:openai")).toBeUndefined();
    expect(MediaKind.parse("video")).toBe("video");
    expect(profileAllows(profile, { kind: "media", id: source }, "gpt-image-1", "image")).toBe(
      true,
    );
    expect(profileAllows(profile, { kind: "media", id: source }, null, "image")).toBe(false);
    expect(profileAllows(profile, { kind: "media", id: source }, "another-model", "image")).toBe(
      false,
    );
    expect(
      profileAllows(profile, { kind: "media", id: "media:video:openai" }, "gpt-image-1", "image"),
    ).toBe(false);
  });

  it("holds a rule that gives an address to connections at that address", () => {
    const gateway = ModelProfile.parse({
      version: 1,
      name: "Pinned",
      allow: {
        chat: [{ source: "connection:Work", baseUrl: "https://llm.example.com/v1", models: ["*"] }],
      },
    });
    const at = (baseUrl: string | null) =>
      connectionFacts({ id: "con_1", provider: "openai-compatible", uniqueName: "Work", baseUrl });
    expect(profileAllows(gateway, at("https://LLM.example.com/v1/"), "m", "chat")).toBe(true);
    for (const other of ["https://evil.example/v1", "https://llm.example.com/v2", null]) {
      expect(profileAllows(gateway, at(other), "m", "chat")).toBe(false);
    }
    const rule = (source: string) =>
      ProfileRule.safeParse({ source, baseUrl: "https://llm.example.com/v1", models: ["*"] });
    expect(rule("openai").success).toBe(true);
    for (const source of ["*", "sign-in", "sign-in:claude", "media:image:openai"]) {
      expect(rule(source).success).toBe(false);
    }
  });

  it("wants the address in the rule for a connection that needs it", () => {
    const profile = (rule: object) =>
      ModelProfile.parse({ version: 1, name: "P", allow: { chat: [{ models: ["*"], ...rule }] } });
    const facts = (needsAddress?: "by-name" | "always") =>
      connectionFacts({
        id: "con_1",
        provider: "openai",
        uniqueName: "Work",
        baseUrl: "https://api.openai.com/v1",
        ...(needsAddress ? { needsAddress } : {}),
      });
    const allows = (rule: object, needs?: "by-name" | "always") =>
      profileAllows(profile(rule), facts(needs), "m", "chat");
    const address = { baseUrl: "https://api.openai.com/v1" };
    expect(allows({ source: "connection:Work" })).toBe(true);
    expect(allows({ source: "connection:Work" }, "by-name")).toBe(false);
    expect(allows({ source: "connection:Work", ...address }, "by-name")).toBe(true);
    expect(allows({ source: "openai" }, "by-name")).toBe(true);
    expect(allows({ source: "openai" }, "always")).toBe(false);
    expect(allows({ source: "openai", ...address }, "always")).toBe(true);
    // Any source is what it says.
    expect(allows({ source: "*" }, "always")).toBe(true);
  });

  it("round-trips the policy the pickers read", () => {
    const policy = {
      profile: team,
      info: { name: "team", label: "Team", description: null, error: null },
      connections: [{ id: "con_1", provider: "sarvam-ai", uniqueName: null }],
    };
    expect(ModelPolicyResponse.parse(JSON.parse(JSON.stringify(policy)))).toEqual(policy);
    expect(connectionFacts(policy.connections[0] as never)).toEqual({
      kind: "connection",
      id: "con_1",
      provider: "sarvam-ai",
    });
  });
});
