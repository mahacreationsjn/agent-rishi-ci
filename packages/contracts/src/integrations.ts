import { z } from "zod";
import { ActionKind } from "./action-kinds";

export const IntegrationActionKind = z.union([z.literal("read"), ActionKind]);
export type IntegrationActionKind = z.infer<typeof IntegrationActionKind>;

export const GITHUB_ISSUES_TOKEN_ENV = "AGENT_RISHI_GITHUB_ISSUES_TOKEN";
export const GITHUB_ISSUE_READ_TOOL = "integration_read_github_issue";

/** The destination binds the grant to the GitHub repository as well as the project ID. */
export const GithubIssuesDestination = z
  .string()
  .regex(/^mcp:github-issues:[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9._-]{1,100}$/);

export function githubIssuesDestination(repo: { owner: string; repo: string }): string {
  return `mcp:github-issues:${repo.owner.toLowerCase()}/${repo.repo.toLowerCase()}`;
}

export function isGithubIssuesCredential(item: { kind: string; envName?: string | null }): boolean {
  return item.kind === "env-secret" && item.envName === GITHUB_ISSUES_TOKEN_ENV;
}

/** The role's project supplies the repository. The model only supplies the issue number. */
export const ReadGithubIntegrationIssue = z.strictObject({ issueNumber: z.int().positive() });
