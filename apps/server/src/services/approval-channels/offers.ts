import {
  type BudgetStopAnswer,
  describeInboxReport,
  type InboxItem,
  inboxReport,
  inboxReportMoney,
  type PlanningApprovalDecision,
  type PlanningRun,
  planningApprovalInboxId,
  planningApprovalRevisionKey,
} from "@agent-rishi/contracts";
import type { Action } from "./telegram-state";
import { digest } from "./telegram-state";

export interface ApprovalOffer {
  revision: string;
  text: string;
  buttons: readonly { code: Action; label: string }[];
  decide(code: Action): void;
}

interface ApprovalOffersDeps {
  planningRun(id: string): PlanningRun | undefined;
  decidePlanning(id: string, decision: PlanningApprovalDecision): void;
  decideBudget(item: InboxItem, decision: BudgetStopAnswer): void;
}

/** Only these two card types have a useful summary made entirely from structured fields. */
export function approvalOffer(
  item: InboxItem,
  deps: ApprovalOffersDeps,
): ApprovalOffer | undefined {
  if (item.status !== "open") return undefined;
  const report = describeInboxReport(inboxReport(item));
  if (item.kind === "budget_stop" && item.budget) {
    const { budgetId, episodeId, period, timezone, sessionId, spentUsd, limitUsd } = item.budget;
    return {
      revision: digest(
        JSON.stringify([
          item.kind,
          item.id,
          item.createdAt,
          budgetId,
          episodeId,
          period,
          timezone,
          sessionId,
          spentUsd,
          limitUsd,
        ]),
      ),
      text: `${report.title}
${report.body}
${sessionId ? "Run budget" : "Shared budget"} · Period starts ${period}.
See the Inbox for the budget scope.`,
      buttons: [
        { code: "a", label: "Allow this period" },
        { code: "k", label: "Keep stopped" },
      ],
      decide(code) {
        if (code === "a" || code === "k")
          deps.decideBudget(item, { decision: code === "a" ? "allow" : "keep" });
      },
    };
  }
  if (item.kind !== "planning_approval") return undefined;
  const prefix = planningApprovalInboxId("");
  if (!item.id.startsWith(prefix)) return undefined;
  const run = deps.planningRun(item.id.slice(prefix.length));
  if (run?.status !== "awaiting_approval" || run.projectId !== item.projectId) return undefined;
  const plan = run.reports.findLast((record) => record.kind === "plan")?.report;
  const estimate = run.reports.findLast((record) => record.kind === "estimate")?.report;
  if (!plan || !estimate || plan.planVersion !== estimate.planVersion) return undefined;
  const { planVersion, estimateVersion, requestedCapUsd, estimatedRangeUsd } = estimate;
  const revision = planningApprovalRevisionKey(planVersion, estimateVersion);
  if (revision !== item.requestId || requestedCapUsd < estimatedRangeUsd.high) return undefined;
  const cap = inboxReportMoney(requestedCapUsd);
  return {
    revision: digest(
      JSON.stringify([item.kind, item.id, item.createdAt, revision, plan, estimate]),
    ),
    text: [
      report.title,
      report.body,
      `Plan v${planVersion} · Estimate v${estimateVersion} · ${plan.tasks.length} ${plan.tasks.length === 1 ? "task" : "tasks"}.`,
      `Estimated ${inboxReportMoney(estimatedRangeUsd.low)}–${inboxReportMoney(estimatedRangeUsd.high)}. Cap ${cap}.`,
      "Review the full plan in the Inbox before approving.",
    ].join("\n"),
    buttons: [{ code: "p", label: `Approve at ${cap}` }],
    decide(code) {
      if (code === "p")
        deps.decidePlanning(run.id, {
          action: "approve",
          planVersion,
          estimateVersion,
          approvedCapUsd: requestedCapUsd,
        });
    },
  };
}
