import { describe, expect, it } from "vitest";
import {
  allowedFor,
  allowsEveryModel,
  connectionFacts,
  ModelPolicyResponse,
  profileAllows,
} from "../src/model-policy";
import { BUILT_IN_PROFILE, type ModelProfile } from "../src/model-profiles";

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
