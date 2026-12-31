import { describe, expect, it } from "vitest";
import { FactoryItem, FactoryPendingSwitch, FactoryTuning, FactoryTuningPatch } from "../src";
import { ts } from "./fixtures";

const baseItem = {
  id: "i1",
  projectId: "p1",
  workKey: "issue:163",
  title: "Switch provider at limit",
  summary: "Move work to another provider",
  source: "issue" as const,
  area: null,
  acceptanceCriteria: ["Work continues"],
  score: null,
  stage: "building" as const,
  issue: { number: 163, url: "https://github.com/acme/app/issues/163" },
  pr: { number: 170, url: "https://github.com/acme/app/pull/170", state: "open" as const },
  builderSessionId: "s-old",
  builderProvider: "claude",
  reviewerSessionId: null,
  reviewerProvider: null,
  reviewerNote: null,
  review: null,
  checks: [],
  attempts: 1,
  reason: null,
  note: null,
  mergeSha: null,
  revertOf: null,
  triageRequestedAt: null,
  createdAt: ts,
  updatedAt: ts,
  mergedAt: null,
  finishedAt: null,
};

describe("factory provider switch contracts", () => {
  it("defaults switchProviderOnLimit to true and switchProviderWaitMin to 30", () => {
    const tuning = FactoryTuning.parse({});
    expect(tuning.switchProviderOnLimit).toBe(true);
    expect(tuning.switchProviderWaitMin).toBe(30);

    expect(FactoryTuningPatch.parse({ switchProviderOnLimit: false })).toEqual({
      switchProviderOnLimit: false,
    });
    expect(FactoryTuningPatch.parse({ switchProviderWaitMin: 0 })).toEqual({
      switchProviderWaitMin: 0,
    });
    expect(() => FactoryTuningPatch.parse({ switchProviderWaitMin: -1 })).toThrow();
  });

  it("parses FactoryItem with pendingSwitch populated mid-switch including queued messages", () => {
    const pending = FactoryPendingSwitch.parse({
      fromSessionId: "s-old",
      fromProvider: "claude",
      toProvider: "codex",
      worktreePath: "/tmp/wt/app/s-old",
      branch: "agent-rishi/issue-163",
      baseBranch: "main",
      switchNumber: 1,
      reason: "claude is at its usage limit until 2026-12-31T20:00:00.000Z",
      startedAt: ts,
      newSessionId: "s-new",
      queued: [{ text: "Please fix lint too", intent: "i1:fix:1" }],
    });

    const parsed = FactoryItem.parse({
      ...baseItem,
      nudges: { verifying: ts },
      pendingSwitch: pending,
    });
    expect(parsed.pendingSwitch).toEqual(pending);
    expect(parsed.nudges.verifying).toBe(ts);
  });

  it("parses FactoryItem after a switch with ISO timestamps in nudges and rejects non-ISO values", () => {
    const parsed = FactoryItem.parse({
      ...baseItem,
      builderSessionId: "s-new",
      builderProvider: "codex",
      nudges: {
        limit_switch_1: ts,
        limit_switch_skip_claude: "2026-12-31T20:00:00.000Z",
      },
      pendingSwitch: null,
    });
    expect(parsed.pendingSwitch).toBeNull();
    expect(parsed.nudges.limit_switch_1).toBe(ts);

    expect(() =>
      FactoryItem.parse({
        ...baseItem,
        nudges: { limit_switch_pending: '{"fromProvider":"claude"}' },
      }),
    ).toThrow();
  });

  it("defaults pendingSwitch to null on older items without the field", () => {
    const parsed = FactoryItem.parse({ ...baseItem, nudges: {} });
    expect(parsed.pendingSwitch).toBeNull();
  });
});
