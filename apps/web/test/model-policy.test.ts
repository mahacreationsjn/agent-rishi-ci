import type { ModelPolicyResponse, ProviderInfo } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import {
  allowedProviders,
  connectionAllowed,
  NOT_ALLOWED_NOTE,
  signInAllowed,
  UTILITY_USE,
} from "@/lib/model-policy";

const policy: ModelPolicyResponse = {
  profile: {
    version: 1,
    name: "Team",
    allow: {
      "code-agent": [
        { source: "sign-in:claude", models: ["opus"] },
        { source: "connection:Sarvam", models: ["sarvam-*"] },
      ],
    },
    tags: {},
  },
  info: { name: "team", label: "Team", description: null, error: null },
  connections: [
    { id: "con_a", provider: "sarvam-ai", uniqueName: "Sarvam" },
    { id: "con_b", provider: "xai", uniqueName: null },
  ],
};

const claude = {
  id: "claude",
  models: [
    { id: "opus", label: "Opus", efforts: [], isDefault: true },
    { id: "haiku", label: "Haiku", efforts: [] },
  ],
} as unknown as ProviderInfo;

describe("the pickers under a model profile", () => {
  it("leave out what the profile doesn't allow, but keep the chosen model, marked", () => {
    expect(allowedProviders([claude], policy)[0]?.models.map((m) => m.id)).toEqual(["opus"]);
    const kept = allowedProviders([claude], policy, { provider: "claude", model: "haiku" })[0];
    expect(kept?.models.map((m) => [m.id, m.description])).toEqual([
      ["opus", undefined],
      ["haiku", NOT_ALLOWED_NOTE],
    ]);
  });

  it("leave nothing out while the profile loads; the server refuses regardless", () => {
    expect(allowedProviders([claude], null)[0]?.models).toHaveLength(2);
    expect(signInAllowed(null, claude, "haiku")).toBe(true);
  });

  it("check a default and a connection's models as the server does", () => {
    expect(signInAllowed(policy, claude, null)).toBe(true);
    expect(signInAllowed(policy, claude, "default")).toBe(true);
    expect(connectionAllowed(policy, "con_a", "sarvam-105b")).toBe(true);
    expect(connectionAllowed(policy, "con_a", "other")).toBe(false);
    expect(connectionAllowed(policy, "con_b", "sarvam-105b")).toBe(false);
    expect(connectionAllowed(policy, "con_gone", "sarvam-105b")).toBe(false);
  });

  it("follow the use: the utility picker by the utility rules, its default only by '*'", () => {
    const both: ModelPolicyResponse = {
      ...policy,
      profile: {
        ...policy.profile,
        allow: {
          "code-agent": [{ source: "sign-in:claude", models: ["opus"] }],
          utility: [{ source: "sign-in:claude", models: ["haiku"] }],
        },
      },
    };
    const forUtility = allowedProviders([claude], both, null, UTILITY_USE)[0];
    expect(forUtility?.models.map((m) => m.id)).toEqual(["haiku"]);
    // Claude names opus as its session default; the utility model's own default is unnamed.
    expect(signInAllowed(both, claude, null, UTILITY_USE)).toBe(false);
  });

  it("don't take a synthetic 'default' entry as a named default", () => {
    const codex = {
      id: "codex",
      models: [{ id: "default", label: "Default", efforts: [], isDefault: true }],
    } as unknown as ProviderInfo;
    const onlyDefault: ModelPolicyResponse = {
      ...policy,
      profile: {
        ...policy.profile,
        allow: { "code-agent": [{ source: "sign-in:codex", models: ["default"] }] },
      },
    };
    expect(signInAllowed(onlyDefault, codex, null)).toBe(false);
  });
});
