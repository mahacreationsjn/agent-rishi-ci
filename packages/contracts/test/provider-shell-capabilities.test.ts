import { ProviderCapabilities } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";

const base = {
  resume: true,
  steer: false,
  interrupt: true,
  approvals: true,
  userQuestions: false,
  subagents: false,
  rollback: false,
  fork: false,
  images: false,
  planMode: false,
  reasoningEffort: false,
  mcp: true,
  skills: false,
};

describe("ProviderCapabilities shell and sandbox-network flags", () => {
  it("treats shell and sandboxNoNetwork as optional for older runners", () => {
    const parsed = ProviderCapabilities.parse(base);
    expect(parsed.shell).toBeUndefined();
    expect(parsed.sandboxNoNetwork).toBeUndefined();
  });

  it("round-trips explicit shell and sandboxNoNetwork values", () => {
    for (const flags of [
      { shell: "posix" as const },
      { shell: "powershell" as const, sandboxNoNetwork: true },
      { shell: "cmd" as const, sandboxNoNetwork: false },
    ]) {
      const input = { ...base, ...flags };
      expect(ProviderCapabilities.parse(JSON.parse(JSON.stringify(input)))).toEqual(input);
    }
  });
});
