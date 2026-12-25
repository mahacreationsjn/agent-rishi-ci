import { z } from "zod";
import type { AppServices } from "../../../services/container";
import { markUnattended } from "../../../services/github/issues";
import { defineTool, ToolError } from "../../define";
import { inGithubProject } from "../github/available";
import { assertKeepsMemoryPrivate } from "../memory";
import { githubProject } from "../shared/helpers";
import { controlLabels, userAskedThisTurn } from "./issue-trust";

/** Whether issue `number` is the factory's trusted work that its size check stopped. */
function splitsWork(services: AppServices, projectId: string, number?: number): boolean {
  if (number === undefined) return false;
  return services.factory.data
    .items(projectId)
    .some(
      (i) =>
        i.issue?.number === number &&
        i.trust === "trusted" &&
        i.checks.some((c) => c.name === "size" && c.state === "fail"),
    );
}

/** `list_issues` (§8.3). */
export const listIssues = defineTool({
  name: "list_issues",
  description: "List this project's GitHub issues (open by default), optionally by label.",
  roles: ["pm"],
  scope: "project",
  isAvailable: inGithubProject,
  input: z.object({
    state: z.enum(["open", "closed", "all"]).optional(),
    labels: z.array(z.string()).optional(),
    limit: z.int().min(1).max(100).optional(),
  }),
  handler: async (query, { services, projectId }) => {
    const issues = await services.orchestration.github.listIssues(
      githubProject(services, projectId),
      query,
    );
    return { count: issues.length, issues };
  },
});

/** `get_issue` (§8.3). */
export const getIssue = defineTool({
  name: "get_issue",
  description: "One GitHub issue of this project with its body and comments.",
  roles: ["pm"],
  scope: "project",
  isAvailable: inGithubProject,
  input: z.object({ number: z.int().positive() }),
  handler: async ({ number }, { services, projectId }) =>
    services.orchestration.github.getIssue(githubProject(services, projectId), number),
});

/** `triage_issue` (§8.3, §10 issue triage): labels, comment, accept or decline. */
export const triageIssue = defineTool({
  name: "triage_issue",
  description:
    "Record a triage decision on an issue: ready, needs_info, unsafe, out_of_scope or duplicate, with labels to add or remove and an optional comment (close: true for out of scope or duplicates). Follow the project's policy. When you can't decide, choose needs_info (ask the author the specific questions in the comment) or unsafe (it needs a human decision); don't wait on the user.",
  roles: ["pm"],
  scope: "project",
  isAvailable: inGithubProject,
  input: z.object({
    number: z.int().positive(),
    decision: z.enum(["ready", "needs_info", "unsafe", "out_of_scope", "duplicate"]),
    labels: z.array(z.string()).optional(),
    removeLabels: z.array(z.string()).optional(),
    comment: z.string().min(1).max(10_000).optional(),
    close: z.boolean().optional(),
  }),
  handler: async ({ number, ...triage }, ctx) => {
    const { services, projectId } = ctx;
    const project = githubProject(services, projectId);
    if (!userAskedThisTurn(services, ctx)) {
      const control = controlLabels(services, projectId);
      const named = [...(triage.labels ?? []), ...(triage.removeLabels ?? [])];
      const refused = named.filter((l) => control.has(l.trim().toLowerCase()));
      if (refused.length > 0) {
        throw new ToolError(
          `Not changed: ${refused.join(", ")} starts or holds work in Agent Rishi, and this turn wasn't started by the user's own message. Leave it to the user (or use factory_hold_issue), and call again without it.`,
        );
      }
    }
    assertKeepsMemoryPrivate(ctx, triage.comment);
    return services.orchestration.github.triageIssue(project, number, triage);
  },
});

/** `create_issue` (§8.3). */
export const createIssue = defineTool({
  name: "create_issue",
  description:
    "Create a GitHub issue in this project (for planned work: include a work key and acceptance criteria in the body). One you create in a turn the user's own message didn't start waits for the user before work starts on it, except a part of factory work that was too large (partOf).",
  roles: ["pm"],
  scope: "project",
  isAvailable: inGithubProject,
  input: z.object({
    title: z.string().trim().min(1).max(256),
    body: z.string().max(60_000),
    labels: z.array(z.string()).optional(),
    partOf: z
      .int()
      .positive()
      .optional()
      .describe("The issue whose work was too large for the factory, when this is a part of it"),
  }),
  handler: async ({ partOf, ...issue }, ctx) => {
    const { services, projectId } = ctx;
    const project = githubProject(services, projectId);
    assertKeepsMemoryPrivate(ctx, issue.title, issue.body);
    const known = userAskedThisTurn(services, ctx) || splitsWork(services, projectId, partOf);
    const body = known ? issue.body : markUnattended(issue.body);
    return services.orchestration.github.createIssue(project, { ...issue, body });
  },
});
