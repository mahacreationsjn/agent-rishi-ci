import { describe, expect, it } from "vitest";
import { describeInboxReport, InboxItem, InboxReport, inboxReport } from "../src";

const stamp = "2026-12-02T00:00:00.000Z";

describe("Inbox reports", () => {
  it("round-trips only shareable fields and shows known cost without identifiers", () => {
    const item = InboxItem.parse({
      id: "private-id",
      title: "private-title",
      body: "private text",
      kind: "budget_stop",
      status: "open",
      priority: "high",
      notify: "needs_you",
      projectId: "private-project",
      sessionId: null,
      threadId: null,
      itemId: null,
      requestId: null,
      issue: null,
      pr: null,
      automationRunId: null,
      createdAt: stamp,
      updatedAt: stamp,
      resolvedAt: null,
      resolution: null,
      budget: {
        budgetId: "private-budget",
        episodeId: "private-episode",
        period: "2026-12-02",
        timezone: "UTC",
        sessionId: null,
        spentUsd: 12.5,
        limitUsd: 10,
        scopeLabel: "private scope",
      },
    });
    const report = inboxReport(item);
    expect(InboxReport.parse(JSON.parse(JSON.stringify(report)))).toEqual({
      kind: "budget_stop",
      status: "open",
      category: "needs_you",
      attention: "decision",
      cost: { spentUsd: 12.5, limitUsd: 10 },
    });
    expect(InboxReport.safeParse({ ...report, title: item.title }).success).toBe(false);
    expect(describeInboxReport(report)).toEqual({
      title: "Budget reached",
      body: "The budget is holding new work. $12.50 spent of $10.00.",
    });
  });

  it("only calls for attention when open and distinguishes a human review from a factory notice", () => {
    const base = {
      kind: "pr_review",
      status: "open",
      notify: "needs_you",
      priority: "normal",
    } as const;
    expect(inboxReport(base).attention).toBe("review");
    expect(inboxReport({ ...base, status: "resolved" }).attention).toBe("none");
    expect(inboxReport({ ...base, notify: "factory" }).attention).toBe("none");
    const older = { ...base, kind: "question" } as const;
    expect(inboxReport(older)).not.toHaveProperty("cost");
    expect(inboxReport(older).attention).toBe("decision");
  });
});
