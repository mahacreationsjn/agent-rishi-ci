import type { FactoryItem, MergeCheck, ReviewVerdict } from "@agent-rishi/contracts";

/** Why the builder is asked to rebase, completing "your pull request #N …". */
export const REBASE_WHY = {
  conflicts: (branch: string) =>
    `has merge conflicts with \`${branch}\` (another change merged first), so GitHub runs no CI on it and it can't merge.`,
  worktree:
    "is in verification and your worktree had been cleaned up; this message brings it back, because the factory's audit runs there.",
} as const;

/**
 * Bring the builder's PR up to date with the base branch (another merge left it conflicting,
 * or it is back after a cleanup). Not a revise round.
 */
export function rebasePrompt(item: FactoryItem, branch: string, why: string, ask = 1): string {
  return [
    `**Rebase**: your pull request${item.pr ? ` #${item.pr.number}` : ""} ${why}${ask > 1 ? ` It still has conflicts (request ${ask}).` : ""}`,
    `Fetch, rebase your branch onto the latest \`origin/${branch}\` and resolve any conflicts, keeping both sides' intent. Run the tests, then push with \`create_pull_request\` (it updates the same PR), and call \`finish\`.`,
    "Change nothing else. This doesn't count as a revise round; the merge checks run again on the new head.",
  ].join("\n");
}

/** A review verdict that arrived after a revise round started: its findings join that round. */
export function lateReviewPrompt(item: FactoryItem, verdict: ReviewVerdict): string {
  const unmet = verdict.criteria
    .filter((c) => !c.met)
    .map((c) => `- Not met: ${c.criterion}${c.note ? ` (${c.note})` : ""}`);
  return [
    `**Also address**: the reviewer's verdict on pull request${item.pr ? ` #${item.pr.number}` : ""} arrived after this revise round started (${verdict.verdict}): ${verdict.summary}`,
    ...unmet,
    ...verdict.security.concerns.map((c) => `- Security: ${c}`),
    verdict.tests.adequate
      ? ""
      : `- Tests: not adequate${verdict.tests.note ? ` (${verdict.tests.note})` : ""}`,
    verdict.vision.aligned ? "" : `- Vision: ${verdict.vision.note ?? "not aligned"}`,
    "Fix these in the same revise round, before you push. The reviewer looks again afterwards.",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

/** Message to the PM when a pull request is over the size limit. */
export function tooLargePrompt(item: FactoryItem, detail: string, failed: MergeCheck[]): string {
  const others = failed.filter((c) => c.name !== "size");
  const pr = item.pr ? `pull request #${item.pr.number}` : "its pull request";
  return [
    `Item ${item.id} ("${item.title}", ${pr}) is too large for the factory: ${detail}.`,
    others.length > 0
      ? `It also failed: ${others.map((c) => `${c.name} (${c.detail ?? "failed"})`).join("; ")}.`
      : "Every other check that ran passed.",
    "Decide now; don't ask the user:",
    `- If the work can be split, open the parts as smaller issues with \`create_issue\` (each under the limit, with acceptance criteria${item.issue ? `, and \`partOf: ${item.issue.number}\`` : ""}); the factory picks them up. Then close the oversized pull request on GitHub.`,
    `- If it can't be split (an initial scaffold, a stack migration), call \`factory_allow_large_change\` with item ${item.id} and the reason. The checks run again${others.length > 0 ? ", the builder gets a revise round for the other failures," : ""} and it moves on once the rest pass.`,
  ].join("\n");
}
