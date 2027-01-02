import { z } from "zod";
import type { AppServices } from "../../../services/container";
import { defineTool, type ToolAvailabilityContext } from "../../define";
import { inGithubProject } from "./available";

/** Listed in GitHub projects, except to sessions that may not write: read-only, or planning (§11.2). */
function available(services: AppServices, caller?: ToolAvailabilityContext): boolean {
  if (!inGithubProject(services, caller)) return false;
  if (!caller?.sessionId) return true;
  try {
    const { session } = services.sessions.detail(caller.sessionId);
    return session.autonomy !== "read_only" && !session.planMode;
  } catch {
    return true;
  }
}

/** `create_pull_request` (§8.3, §9): push the session branch and open or update its PR. */
export const createPullRequestTool = defineTool({
  name: "create_pull_request",
  description:
    "Push your branch and open a pull request for your work (or update the title/body of the one already open for your branch). The body gets `Fixes #<issue>` for your session's issue (or `issue`) and a link to this Agent Rishi session. Commit your changes first, or pass `commitMessage` to commit everything that is uncommitted. Use `draft: true` for work that is not ready for review. Only for GitHub projects.",
  roles: ["agent"],
  scope: "session",
  isAvailable: available,
  alwaysLoad: true,
  input: z.object({
    title: z.string().min(1).max(256).describe("Conventional, imperative title"),
    body: z
      .string()
      .max(60_000)
      .optional()
      .describe("Markdown: what changed, why, and how it was tested"),
    draft: z.boolean().optional(),
    base: z.string().min(1).optional().describe("Target branch; default the session's base branch"),
    issue: z
      .int()
      .positive()
      .optional()
      .describe("Issue the PR resolves; default the session's issue"),
    commitMessage: z
      .string()
      .min(1)
      .max(5_000)
      .optional()
      .describe("Commit uncommitted changes with this message before pushing"),
  }),
  handler: async (input, { services, sessionId }) => {
    // A factory builder whose spec waits for a person's approval builds nothing yet.
    services.factory.assertMayOpenPr(sessionId);
    const result = await services.github.createPullRequest(sessionId, input);
    services.factory.kickRelatedDiscovery(sessionId, result.number);
    const verb = result.created ? "Opened" : "Updated";
    const commit = result.commit ? ` Committed ${result.commit.slice(0, 7)} first.` : "";
    return `${verb} pull request #${result.number} (${result.state}) from ${result.branch} into ${result.base}: ${result.url}.${commit} Attach evidence with attach_evidence.`;
  },
});
