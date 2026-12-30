import type { ModelInfo } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { selectDistinctFamilyModels } from "../src/services/teams/parallel-families";
import { aggregateValidationReports } from "../src/services/teams/parallel-validate";
import { unpricedModelHold } from "../src/services/usage/unpriced";

describe("Track B — Decision Intelligence & Fail-Closed Budget Guard", () => {
  it("selects 3 distinct model families from runtime catalog without hardcoding versions", () => {
    const catalog: ModelInfo[] = [
      { id: "gpt-6-luna", label: "GPT 6 Luna", efforts: [] },
      { id: "claude-haiku-5.5", label: "Claude Haiku 5.5", efforts: [] },
      { id: "glm-5.3-flash", label: "GLM 5.3 Flash", efforts: [] },
    ];

    const selected = selectDistinctFamilyModels(catalog, ["gpt", "claude", "glm"]);
    expect(selected?.get("gpt")?.id).toBe("gpt-6-luna");
    expect(selected?.get("claude")?.id).toBe("claude-haiku-5.5");
    expect(selected?.get("glm")?.id).toBe("glm-5.3-flash");

    // Fails closed if any requested family is unavailable
    expect(selectDistinctFamilyModels(catalog.slice(0, 2), ["gpt", "claude", "glm"])).toBeNull();
  });

  it("aggregates independent validator stances, evidence, and disagreements", () => {
    const agg = aggregateValidationReports([
      {
        family: "gpt",
        model: "gpt-6-luna",
        provider: "opencode",
        sessionId: "s-1",
        status: "completed",
        error: null,
        counted: true,
        report: {
          stance: "proceed",
          confidence: 0.9,
          summary: "Strong fit",
          evidence: "Market demand verified",
          assumptions: "Budget < $10",
        },
      },
      {
        family: "claude",
        model: "claude-haiku-5.5",
        provider: "opencode",
        sessionId: "s-2",
        status: "completed",
        error: null,
        counted: true,
        report: {
          stance: "caution",
          confidence: 0.6,
          summary: "Check tool-call compatibility",
          evidence: "Needs tool-call test",
          assumptions: "OpenCode serve stable",
        },
      },
      {
        family: "glm",
        model: "glm-5.3-flash",
        provider: "opencode",
        sessionId: "s-3",
        status: "completed",
        error: null,
        counted: true,
        report: {
          stance: "proceed",
          confidence: 0.85,
          summary: "Low cost",
          evidence: "Token cost fits",
          assumptions: "Max 2 review cycles",
        },
      },
    ]);

    expect(["aligned", "mixed", "divergent"]).toContain(agg.consensus);
    expect(agg.validators).toHaveLength(3);
    expect(agg.disagreements.length).toBeGreaterThan(0);
    expect(agg.evidence.length).toBe(3);
  });

  it("enforces fail-closed hold for unpriced concrete models", () => {
    const hold = unpricedModelHold(
      {
        provider: "opencode",
        model: "unpriced-experimental-model",
        connection: "connection:zen",
        role: "agent",
        projectId: "proj-1",
        sessionId: null,
      },
      [],
      "2026-12-13",
    );
    expect(hold).not.toBeNull();
    expect(hold?.budgetId).toBe("unpriced:opencode:unpriced-experimental-model");
  });
});
