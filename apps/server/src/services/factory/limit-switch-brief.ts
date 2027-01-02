import type { FactoryItem, FactoryQueuedSwitchMessage, Session } from "@agent-rishi/contracts";
import { UNTRUSTED_INPUT } from "./prompts";
import { specFeedback } from "./prompts-spec";

/**
 * Brief handed to a replacement factory builder taking over the previous builder's existing
 * worktree after a usage limit switch (§10.1, `limit-switch.ts`).
 */
export function buildTakeoverBrief(opts: {
  item: FactoryItem;
  source: Session;
  fromName: string;
  toName: string;
  reason: string;
  queued: readonly FactoryQueuedSwitchMessage[];
  model?: string | null;
  free?: boolean;
}): string {
  const { item, source, fromName, toName, reason, queued, model, free } = opts;
  const pr = item.pr ?? source.pr;
  const targetLabel = free && model ? `${toName} (${model}, free)` : toName;
  const lines: string[] = [
    `You are taking over an in-progress factory build ("${item.title}") from ${fromName} on ${targetLabel} because ${reason}.`,
    source.branch
      ? `You are running in the exact same worktree (\`${source.worktreePath ?? source.cwd}\`) on branch \`${source.branch}\`. All uncommitted changes, untracked files, and ignored files from ${fromName} are already here in place.`
      : `You are running in the exact same worktree (\`${source.worktreePath ?? source.cwd}\`). All uncommitted changes, untracked files, and ignored files from ${fromName} are already here in place.`,
  ];

  if (item.issue) {
    lines.push(`Issue: #${item.issue.number} ${item.issue.title} (${item.issue.url})`);
    lines.push(UNTRUSTED_INPUT);
  } else if (item.seenCommenters.length > 0) {
    lines.push(UNTRUSTED_INPUT);
  }

  if (pr) {
    lines.push(
      `Existing pull request: #${pr.number} (${pr.url}). **Do NOT open a new pull request.** Push your commits to branch \`${source.branch ?? "this branch"}\` to update PR #${pr.number} in place.`,
    );
  }

  if (item.attempts > 0) {
    const failed = item.checks
      .filter((c) => c.state === "fail")
      .map((c) => `- ${c.name}: ${c.detail ?? "failed"}`);
    lines.push(
      [
        `Current revise round: ${item.attempts} (this switch does not use a revise round).`,
        ...(failed.length > 0 ? ["Failing checks to address:", ...failed] : []),
      ].join("\n"),
    );
  }

  if (item.investigation) {
    const kind = item.investigation.kind === "analysis" ? "Spec / analysis" : "Reproduction";
    lines.push(
      [
        `## ${kind} (already recorded)`,
        item.investigation.summary,
        ...(item.investigation.details ? ["", item.investigation.details] : []),
        ...(item.acceptanceCriteria.length > 0
          ? ["", "Acceptance criteria:", ...item.acceptanceCriteria.map((c) => `- ${c}`)]
          : []),
      ].join("\n"),
    );
  }

  if (item.specApproval?.state === "approved") {
    lines.push(
      "## Spec approval\n\nYour spec is **already approved**. Do NOT re-analyze or ask for approval again; carry on implementing it.",
    );
  } else if (item.specApproval?.state === "pending") {
    lines.push(
      "## Spec approval\n\nYour spec is **waiting for a person's approval**. Do NOT edit files or open a pull request yet; end your turn and wait for the decision.",
    );
  } else if (item.specApproval?.state === "changes_requested") {
    const fb = specFeedback(item);
    lines.push(
      [
        "## Spec approval",
        "",
        "A person asked for changes to your spec before it is built:",
        ...(fb ? [`<feedback>${fb}</feedback>`] : []),
        "Update the analysis and call `factory_submit_analysis` again. Do NOT edit files or open a pull request yet.",
      ].join("\n"),
    );
  }

  if (queued.length > 0) {
    lines.push(
      [`## Queued factory requests from ${fromName}`, "", ...queued.map((q) => `- ${q.text}`)].join(
        "\n",
      ),
    );
  }

  lines.push(
    "## Next step\n\nRun `git status` and `git diff` to see what is already in the worktree before making changes, then continue the task from where it left off.",
  );

  return lines.join("\n\n");
}
