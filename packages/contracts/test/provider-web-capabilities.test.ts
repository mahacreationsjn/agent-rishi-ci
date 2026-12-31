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

describe("ProviderCapabilities web flags", () => {
  it("treats webSearch and webFetch as optional for older runners", () => {
    const parsed = ProviderCapabilities.parse(base);
    expect(parsed.webSearch).toBeUndefined();
    expect(parsed.webFetch).toBeUndefined();
  });

  it("round-trips explicit webSearch and webFetch values", () => {
    for (const flags of [
      { webSearch: true, webFetch: true },
      { webSearch: true, webFetch: false },
      { webSearch: false, webFetch: false },
    ]) {
      const input = { ...base, ...flags };
      expect(ProviderCapabilities.parse(JSON.parse(JSON.stringify(input)))).toEqual(input);
    }
  });
});
