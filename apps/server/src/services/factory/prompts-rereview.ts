import type { FactoryItem } from "@agent-rishi/contracts";
import { PROVE_AGAIN } from "./prompts-review-proof";

/** One verdict per review, but a call rejected for invalid input never counts as it. */
export const SUBMIT_REVIEW_RETRY =
  "If the call is rejected for invalid input, nothing was recorded: fix what the error names and call it again. Once a verdict is recorded, don't submit another.";

/** Ask a reviewer to look again after a revision. */
export function reReviewPrompt(
  item: FactoryItem,
  comments = "",
  proof = false,
  testIntegrity = "",
): string {
  const more = proof ? `\n${PROVE_AGAIN}${comments ? `\n${comments}` : ""}` : "";
  const findings = testIntegrity ? `\n\n${testIntegrity}` : "";
  return `The author pushed a revision to pull request #${item.pr?.number ?? "?"}. Review the updated change again against the same criteria and submit one fresh verdict with \`factory_submit_review\`. CI on its new head is still the authority for the full test suite, and your local environment is never a reason to request changes. ${SUBMIT_REVIEW_RETRY}${more}${findings}`;
}
