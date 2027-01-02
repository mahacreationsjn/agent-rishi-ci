import { describe, expect, it } from "vitest";
import {
  FactoryItem,
  FactoryPendingReviewerSwitch,
  FactoryPendingSwitch,
  FactoryTuning,
  FactoryTuningPatch,
} from "../src";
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
    expect(parsed.pendingSwitch?.toModel).toBeNull();
    expect(parsed.pendingSwitch?.toModelFree).toBe(false);
    expect(parsed.nudges.verifying).toBe(ts);
  });

  it("round-trips free-model fields on pendingSwitch and pendingReviewerSwitch", () => {
    const pending = FactoryPendingSwitch.parse({
      fromSessionId: "s-old",
      fromProvider: "antigravity",
      toProvider: "opencode",
      toModel: "gw/free-coder",
      toModelFree: true,
      worktreePath: "/tmp/wt/app/s-old",
      branch: "agent-rishi/issue-218",
      baseBranch: "main",
      switchNumber: 1,
      reason: "antigravity is at its usage limit",
      startedAt: ts,
    });
    const reviewer = FactoryPendingReviewerSwitch.parse({
      fromProvider: "codex",
      provider: "opencode",
      model: "gw/free-reviewer",
      free: true,
    });
    const parsed = FactoryItem.parse({
      ...baseItem,
      nudges: {},
      pendingSwitch: pending,
      pendingReviewerSwitch: reviewer,
    });
    expect(parsed.pendingSwitch?.toModel).toBe("gw/free-coder");
    expect(parsed.pendingSwitch?.toModelFree).toBe(true);
    expect(parsed.pendingReviewerSwitch).toEqual(reviewer);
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

  it("defaults pendingSwitch and pendingReviewerSwitch to null on older items without the fields", () => {
    const parsed = FactoryItem.parse({ ...baseItem, nudges: {} });
    expect(parsed.pendingSwitch).toBeNull();
    expect(parsed.pendingReviewerSwitch).toBeNull();
  });
});
