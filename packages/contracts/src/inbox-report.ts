import { z } from "zod";
import {
  INBOX_ANSWER_KINDS,
  type InboxItem,
  InboxItemKind,
  InboxItemStatus,
  InboxNotify,
  inboxWaitsOnYou,
} from "./entities/inbox";

/** Ids of the Inbox items that record a factory's decisions; their bodies are Markdown. */
export const FACTORY_DECISION_INBOX_PREFIX = "inbox:factory-decision:";

/** Shareable report fields. Free-form titles, bodies and identifiers stay on the Inbox item. */
export const InboxReport = z.strictObject({
  kind: InboxItemKind,
  status: InboxItemStatus,
  category: InboxNotify,
  attention: z.enum(["decision", "review", "attention", "none"]),
  cost: z
    .strictObject({
      spentUsd: z.number().nonnegative(),
      limitUsd: z.number().positive(),
    })
    .optional(),
});
export type InboxReport = z.infer<typeof InboxReport>;

/** Derive the same report from old stored items, live events and fresh snapshots. */
export function inboxReport(
  item: Pick<InboxItem, "kind" | "status" | "notify" | "priority" | "budget">,
): InboxReport {
  let attention: InboxReport["attention"] = "none";
  if (item.status === "open") {
    if (INBOX_ANSWER_KINDS.includes(item.kind)) attention = "decision";
    else if (item.kind === "pr_review" && item.notify === "needs_you") attention = "review";
    else if (inboxWaitsOnYou(item) || item.notify === "failure") attention = "attention";
  }
  const budget = item.kind === "budget_stop" ? item.budget : undefined;
  return {
    kind: item.kind,
    status: item.status,
    category: item.notify,
    attention,
    ...(budget ? { cost: { spentUsd: budget.spentUsd, limitUsd: budget.limitUsd } } : {}),
  };
}

const REPORT_COPY = {
  question: ["Question from an agent", "An answer is needed to continue."],
  approval: ["Approval needed", "A requested action is waiting for a decision."],
  pr_review: ["Pull request ready for review", "A pull request has reached the review stage."],
  run_failed: ["Run failed", "Open the run to see what failed."],
  triage: ["Triage decision needed", "An item is waiting for a triage decision."],
  automation_result: ["Automation result", "An automation has an update."],
  planning_approval: ["Plan and budget approval", "The Planning Team is waiting for a decision."],
  team_approval: ["Team approval", "A team run is waiting for approval."],
  integration_approval: ["Integration approval", "An external action is waiting for approval."],
  planning_model_wait: [
    "Planning on hold",
    "A Planning Team run waits for a model or for you to resume it.",
  ],
  message: ["Inbox update", "Open the Inbox for details."],
  conflict: ["Session conflict", "A session start conflicts with work already in progress."],
  cleanup_failed: ["Workspace cleanup failed", "The workspace could not be cleaned up."],
  spec_approval: [
    "Feature specification approval",
    "A feature is waiting for its specification to be approved.",
  ],
  spot_check: ["Factory spot check", "The factory has work ready for a spot check."],
  setup_change: ["Project setup changed", "Review the setup commands before allowing them to run."],
  budget_stop: ["Budget reached", "The budget is holding new work."],
} as const satisfies Record<InboxItem["kind"], readonly [string, string]>;

const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function inboxReportMoney(value: number): string {
  return currency.format(value);
}

/** Fixed copy plus typed amounts, suitable for display outside the Inbox. */
export function describeInboxReport(report: InboxReport): { title: string; body: string } {
  const [title, why] = REPORT_COPY[report.kind];
  const budget = report.cost;
  const body = budget
    ? `${why} ${inboxReportMoney(budget.spentUsd)} spent of ${inboxReportMoney(budget.limitUsd)}.`
    : why;
  return { title, body };
}
