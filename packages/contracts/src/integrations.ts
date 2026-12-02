import { z } from "zod";
import { ActionKind } from "./action-kinds";
import { Id, Timestamp } from "./common";

export const IntegrationActionKind = z.union([z.literal("read"), ActionKind]);
export type IntegrationActionKind = z.infer<typeof IntegrationActionKind>;

export const GITHUB_ISSUES_TOKEN_ENV = "AGENT_RISHI_GITHUB_ISSUES_TOKEN";
export const GITHUB_ISSUE_READ_TOOL = "integration_read_github_issue";
export const GITHUB_COMMENT_TOKEN_ENV = "AGENT_RISHI_GITHUB_ISSUE_COMMENT_TOKEN";
export const GITHUB_COMMENT_REQUEST_TOOL = "integration_request_github_comment";

/** The destination binds the grant to the GitHub repository as well as the project ID. */
export const GithubIssuesDestination = z
  .string()
  .regex(/^mcp:github-issues:[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9._-]{1,100}$/);

export function githubIssuesDestination(repo: { owner: string; repo: string }): string {
  return `mcp:github-issues:${repo.owner.toLowerCase()}/${repo.repo.toLowerCase()}`;
}

/** Separate permission for sending from the same repository. */
export const GithubCommentDestination = z
  .string()
  .regex(/^mcp:github-issue-comments:[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9._-]{1,100}$/);

export function githubCommentDestination(repo: { owner: string; repo: string }): string {
  return `mcp:github-issue-comments:${repo.owner.toLowerCase()}/${repo.repo.toLowerCase()}`;
}

export function isGithubCommentCredential(item: {
  kind: string;
  envName?: string | null;
}): boolean {
  return item.kind === "env-secret" && item.envName === GITHUB_COMMENT_TOKEN_ENV;
}

export function isGithubIssuesCredential(item: { kind: string; envName?: string | null }): boolean {
  return item.kind === "env-secret" && item.envName === GITHUB_ISSUES_TOKEN_ENV;
}

/** The role's project supplies the repository. The model only supplies the issue number. */
export const ReadGithubIntegrationIssue = z.strictObject({ issueNumber: z.int().positive() });

/** The exact text shown to the owner and sent to GitHub. */
export const RequestGithubComment = ReadGithubIntegrationIssue.extend({
  body: z
    .string()
    .max(8_000)
    .refine((body) => body.trim().length > 0, "Enter a comment"),
});
export type RequestGithubComment = z.infer<typeof RequestGithubComment>;

/** The owner answers a specific request from the Inbox, once. */
export const IntegrationApprovalDecision = z.strictObject({
  requestId: Id,
  decision: z.enum(["allow_once", "deny"]),
});
export type IntegrationApprovalDecision = z.infer<typeof IntegrationApprovalDecision>;

/** Durable state attached to the Inbox preview. Uncertain claims must never be sent again. */
export const IntegrationApproval = z.strictObject({
  actionKind: z.literal("outbound-message"),
  destination: GithubCommentDestination,
  grantId: Id,
  credentialRevision: Timestamp,
  expiresAt: Timestamp,
  outcome: z.enum(["pending", "expired", "denied", "blocked", "uncertain", "sent"]),
  receiptUrl: z.url({ protocol: /^https$/, hostname: /^github\.com$/ }).optional(),
});
export type IntegrationApproval = z.infer<typeof IntegrationApproval>;
