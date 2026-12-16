import { SessionResult, SessionReview } from "@agent-rishi/contracts";
import { z } from "zod";
import { verdictProblem } from "../../services/sessions/review-send";
import { defineTool, ToolError } from "../define";

/** `finish` (§8.3): the structured result of the session's work. */
export const finish = defineTool({
  name: "finish",
  description:
    "Record the result of your assigned work once it is done (or cannot be done): an outcome, a short summary, and optionally changed files, tests run and next steps. Call it once when the task is complete; you can still answer follow-up messages afterwards.",
  roles: ["agent"],
  scope: "session",
  alwaysLoad: true,
  input: SessionResult.omit({ at: true }).extend({
    summary: z.string().min(1).max(4_000).describe("What was done, in a few sentences"),
    review: SessionReview.omit({ sentAt: true })
      .optional()
      .describe(
        "Only in a review session: your verdict and findings, most severe first. `path` is relative to the repository; `problem` says what is wrong and a concrete case where it fails; `blocking` means it must be fixed before merging.",
      ),
    learned: z
      .array(z.string())
      .optional()
      .describe(
        "Only when your brief asks for it: up to 3 short facts about this repository that later agents should know. They are suggestions: nothing follows them until they are approved.",
      ),
  }),
  handler: async ({ learned = [], ...input }, { services, sessionId }) => {
    const reviews = services.sessionRepo.get(sessionId).forkedFrom?.kind === "review";
    if (input.review) {
      const problem = reviews
        ? verdictProblem(input.review)
        : "`review` is only for a review session: leave it out.";
      if (problem) throw new ToolError(problem);
    }
    const result = { ...input, at: new Date().toISOString() };
    const session = services.sessionRepo.update(sessionId, (s) => ({ ...s, result }));
    if (reviews && !input.review) {
      return "Result recorded, without a verdict: call finish again with your verdict and findings in `review`, so they can be shown and sent to the author.";
    }
    if (learned.length === 0) return "Result recorded.";
    const item =
      session.projectId && services.factory.data.itemForSession(session.projectId, sessionId);
    const kept = services.orchestration.memory.work.learn(session, item || undefined, learned);
    return `Result recorded. What you learned: ${kept} new of ${learned.length} kept as a suggestion.`;
  },
});
