import { SessionResult } from "@agent-rishi/contracts";
import { z } from "zod";
import { defineTool } from "../define";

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
    learned: z
      .array(z.string())
      .optional()
      .describe(
        "Only when your brief asks for it: up to 3 short facts about this repository that later agents should know. They are suggestions: nothing follows them until they are approved.",
      ),
  }),
  handler: async ({ learned = [], ...input }, { services, sessionId }) => {
    const result = { ...input, at: new Date().toISOString() };
    const session = services.sessionRepo.update(sessionId, (s) => ({ ...s, result }));
    if (learned.length === 0) return "Result recorded.";
    const item =
      session.projectId && services.factory.data.itemForSession(session.projectId, sessionId);
    const kept = services.orchestration.memory.work.learn(session, item || undefined, learned);
    return `Result recorded. What you learned: ${kept} new of ${learned.length} kept as a suggestion.`;
  },
});
