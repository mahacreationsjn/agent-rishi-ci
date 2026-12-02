import {
  type GitHubRepo,
  GithubCommentDestination,
  GithubIssuesDestination,
  githubCommentDestination,
  githubIssuesDestination,
  hideValues,
  isGithubCommentCredential,
  isGithubIssuesCredential,
  type Project,
  type TeamSession,
} from "@agent-rishi/contracts";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ServiceError } from "../errors";
import type { VaultService } from "../vault/vault-service";

import { callGithubMcp, type GithubMcpAccess, githubTextResult } from "./github-mcp";

export function githubIssueGrant(
  vault: VaultService,
  project: Project,
  role: string,
  itemIds?: readonly string[],
  permission: "read" | "comment" = "read",
) {
  if (
    project.kind !== "github" ||
    !project.isGitRepo ||
    project.archivedAt ||
    project.remoteWarning ||
    vault.status().state !== "ready"
  )
    return undefined;
  const comment = permission === "comment";
  if (comment && role !== "pm") return undefined;
  const destination = comment
    ? githubCommentDestination(project.github)
    : githubIssuesDestination(project.github);
  const schema = comment ? GithubCommentDestination : GithubIssuesDestination;
  if (!schema.safeParse(destination).success) return undefined;
  const scope = { role, projectId: project.id, destination };
  const grants = vault
    .exactGrants(scope)
    .filter((grant) => !itemIds || itemIds.includes(grant.itemId));
  const matching = new Map<
    string,
    { grant: (typeof grants)[number]; credentialRevision: string }
  >();
  for (const grant of grants) {
    if (matching.has(grant.itemId)) continue;
    const item = vault.get(grant.itemId);
    if (
      item.readable &&
      (comment ? isGithubCommentCredential(item) : isGithubIssuesCredential(item))
    )
      matching.set(grant.itemId, { grant, credentialRevision: item.updatedAt });
  }
  // Revoke old credential grants or rotate the value on the same item to avoid ambiguity.
  const match = matching.size === 1 ? matching.values().next().value : undefined;
  return match ? { ...match, scope, repo: project.github } : undefined;
}

/** Declared integration credentials gate the YAML step without counting as model keys. */
export function teamGithubIssuesAccess(vault: VaultService, project: Project, team: TeamSession) {
  const itemIds = team.permissions?.vaultItemIds ?? [];
  if (!itemIds.length || team.teamId === "planning") return undefined;
  const declared = vault
    .list()
    .some((item) => itemIds.includes(item.id) && isGithubIssuesCredential(item));
  return declared ? Boolean(githubIssueGrant(vault, project, team.roleId, itemIds)) : undefined;
}

const issueDetails = z.object({
  number: z.int().positive(),
  title: z.string(),
  body: z.string().nullish(),
  state: z.enum(["open", "closed"]),
  html_url: z.string(),
});

function parseIssue(result: CallToolResult) {
  const structured = z.object({ issue: issueDetails }).safeParse(result.structuredContent);
  if (structured.success) return structured.data.issue;
  const parsed = issueDetails.safeParse(githubTextResult(result));
  return parsed.success ? parsed.data : undefined;
}

/** Confirm that GitHub resolves the approved issue to this repository, without following PRs. */
export async function readGithubIssue(
  input: GithubMcpAccess & {
    repo: GitHubRepo;
    issueNumber: number;
    knownValues: () => readonly string[];
  },
) {
  try {
    const { owner, repo } = input.repo;
    const result = await callGithubMcp(input, "issue_read", {
      method: "get",
      owner,
      repo,
      issue_number: input.issueNumber,
    });
    if (!input.active()) throw new Error("Issue read refused");
    const issue = parseIssue(result);
    const url = `https://github.com/${owner}/${repo}/issues/${input.issueNumber}`;
    if (issue?.number !== input.issueNumber || issue.html_url.toLowerCase() !== url.toLowerCase()) {
      throw new Error("Unexpected issue result");
    }
    // A response in flight can still echo the applied token after a Vault edit or removal.
    const values = [input.token, ...input.knownValues()];
    return {
      number: issue.number,
      url,
      state: issue.state,
      title: hideValues(issue.title, values).slice(0, 512),
      body: hideValues(issue.body ?? "", values).slice(0, 24_000),
      trust: "untrusted",
    };
  } catch {
    throw new ServiceError(
      502,
      "github_integration_failed",
      "GitHub issue lookup failed. Check the issue number and the integration grant.",
    );
  }
}
