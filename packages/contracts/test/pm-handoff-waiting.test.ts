import { describe, expect, it } from "vitest";
import {
  AutomationTestRunRequest,
  AutomationTestRunResponse,
  BuildHandoffRequest,
  BuildHandoffResponse,
  PmModelChoicesResponse,
  WaitingViewResponse,
} from "../src";

describe("PM model choices, handoff, automation test-run, and waiting view contracts", () => {
  it("round-trips PmModelChoicesResponse through JSON", () => {
    const sample = {
      projectId: "proj_1",
      choices: [
        {
          source: "connection:con_0123456789abcdef0123456789abcdef",
          kind: "connection" as const,
          provider: "opencode",
          connectionId: "con_0123456789abcdef0123456789abcdef",
          connectionName: "Sarvam AI",
          model: "sarvam-105b",
          toolCheck: "passed" as const,
          allowedByPolicy: true,
          available: true,
          reason: null,
          inRouting: false,
          isProjectDefault: false,
        },
      ],
    };
    expect(PmModelChoicesResponse.parse(JSON.parse(JSON.stringify(sample)))).toEqual(sample);
  });

  it("round-trips BuildHandoffRequest and BuildHandoffResponse through JSON", () => {
    const req = BuildHandoffRequest.parse({
      projectId: "proj_1",
      task: "Implement task t1",
      planningRunId: "00000000-0000-4000-8000-000000000101",
    });
    expect(req.tier).toBe("short-term");

    const res = {
      brief: "## What to do\nImplement task t1",
      sections: {
        whatToDo: "Implement task t1",
        rules: "- Keep changes scoped",
        lastVerified: "- Review v2 approved",
        doneCriteria: "- Tests pass",
        evidence: "- [planning:00000000] Plan v2",
      },
      metrics: {
        tier: "short-term" as const,
        briefChars: 34,
        estimatedTokens: 9,
        baselineChars: 1200,
        savedChars: 1166,
        savedPercent: 97.2,
        reportRefsCount: 1,
        modelCalls: 0 as const,
      },
      refs: [
        {
          source: "planning" as const,
          runId: "00000000-0000-4000-8000-000000000101",
          reportId: "rep-1",
          summary: "Plan v2",
        },
      ],
    };
    expect(BuildHandoffResponse.parse(JSON.parse(JSON.stringify(res)))).toEqual(res);
  });

  it("round-trips AutomationTestRunRequest and AutomationTestRunResponse", () => {
    const req = AutomationTestRunRequest.parse({
      projectId: "proj_1",
      sample: { event: "pr.opened", prNumber: 12, labels: ["needs-review"] },
    });
    expect(req.sample?.prNumber).toBe(12);

    const res = {
      automationId: "auto_1",
      projectId: "proj_1",
      triggeredBy: "event" as const,
      outcome: "would_run" as const,
      triggerMatched: true,
      skipReason: null,
      role: "agent" as const,
      connection: { source: "sign-in:claude", id: null, name: "Claude Code sign-in" },
      model: {
        provider: "claude",
        model: null,
        allowedByPolicy: true,
        available: true,
        fallbackUsed: false,
        reason: null,
      },
      permissions: {
        autonomy: "read_only" as const,
        approvedAutonomy: "default" as const,
        toolKindRulesCount: 0,
        toolKindsEnforced: true,
        warnings: [],
      },
      budget: { held: false, holds: [] },
      rendered: {
        workKey: "automation:pr-review:12",
        title: "Review",
        promptPreview: "Review #12",
      },
      issues: [],
      sideEffects: {
        githubWrites: 0 as const,
        externalMessages: 0 as const,
        modelCalls: 0 as const,
        persistedRuns: 0 as const,
      },
    };
    expect(AutomationTestRunResponse.parse(JSON.parse(JSON.stringify(res)))).toEqual(res);
  });

  it("round-trips WaitingViewResponse through JSON", () => {
    const view = {
      items: [
        {
          id: "session:s1",
          kind: "session" as const,
          entityId: "s1",
          projectId: "proj_1",
          projectName: "App",
          title: "Review PR #15",
          workKey: "pr:15",
          lastCompletedStep: "Brief prepared & queued",
          blockerKind: "connection_outage" as const,
          blockerKey: "connection:con_0123456789abcdef0123456789abcdef",
          blocker: "Sarvam AI isn't verified",
          clearedBy: 'Connection "Sarvam AI" becomes verified and available',
          autoResumes: true,
          actionRequired: false,
          inboxItemId: "waiting-outage:connection:con_0123456789abcdef0123456789abcdef",
          since: "2026-12-08T07:00:00.000Z",
        },
      ],
      groups: [
        {
          blockerKey: "connection:con_0123456789abcdef0123456789abcdef",
          blockerKind: "connection_outage" as const,
          blocker: "Sarvam AI isn't verified",
          clearedBy: 'Connection "Sarvam AI" becomes verified and available',
          count: 1,
          autoResumes: true,
          actionRequired: false,
          inboxItemId: "waiting-outage:connection:con_0123456789abcdef0123456789abcdef",
          runIds: ["session:s1"],
        },
      ],
      actionRequiredCount: 0,
      autoResumeCount: 1,
    };
    expect(WaitingViewResponse.parse(JSON.parse(JSON.stringify(view)))).toEqual(view);
  });
});
