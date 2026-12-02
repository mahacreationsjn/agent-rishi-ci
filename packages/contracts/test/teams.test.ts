import { TeamDefinitionFile, TeamReport } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";

const definition = {
  kind: "team",
  version: 1,
  id: "design-review",
  name: "Design review",
  steps: [
    { kind: "role", id: "research", role: "researcher" },
    {
      kind: "review_loop",
      id: "review",
      planner: "designer",
      reviewer: "reviewer",
      maxRounds: 3,
      approveField: "accepted",
      inputs: ["research"],
    },
    { kind: "owner_approval", id: "sign-off", title: "Approve design" },
  ],
};
describe("file-defined teams", () => {
  it("round-trips a file and keeps its declared report handoffs", () => {
    const parsed = TeamDefinitionFile.parse(definition);
    expect(TeamDefinitionFile.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
    expect(parsed.steps[1]).toMatchObject({ inputs: ["research"], approveField: "accepted" });
  });
  it("rejects dependencies on future work and unbounded reviews", () => {
    expect(
      TeamDefinitionFile.safeParse({
        ...definition,
        steps: [
          { kind: "role", id: "research", role: "researcher", inputs: ["review"] },
          ...definition.steps.slice(1),
        ],
      }).success,
    ).toBe(false);
    expect(
      TeamDefinitionFile.safeParse({
        ...definition,
        steps: [{ ...definition.steps[1], maxRounds: 0, inputs: [] }],
      }).success,
    ).toBe(false);
  });
  it("validates structured report values and lineage", () => {
    const report = TeamReport.parse({
      id: "report",
      projectId: "project",
      runId: "run",
      stepId: "review",
      sessionId: "session",
      roleId: "reviewer",
      provider: "codex",
      schemaVersion: 1,
      inputReportIds: ["research-report"],
      recordedAt: "2026-12-01T01:00:00.000Z",
      fields: { accepted: true, summary: "Supported", score: 9 },
    });
    expect(TeamReport.parse(JSON.parse(JSON.stringify(report)))).toEqual(report);
  });
});
