import {
  type GitHubRepo,
  GithubIssuesDestination,
  githubIssuesDestination,
  hideValues,
  isGithubIssuesCredential,
  type Project,
  type TeamSession,
} from "@agent-rishi/contracts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type CallToolResult, CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ServiceError } from "../errors";
import type { VaultService } from "../vault/vault-service";

const ENDPOINT = "https://api.githubcopilot.com/mcp/";
const TIMEOUT_MS = 15_000;

export function githubIssueGrant(
  vault: VaultService,
  project: Project,
  role: string,
  itemIds?: readonly string[],
) {
  if (
    project.kind !== "github" ||
    !project.isGitRepo ||
    project.archivedAt ||
    project.remoteWarning ||
    vault.status().state !== "ready"
  )
    return undefined;
  const destination = githubIssuesDestination(project.github);
  if (!GithubIssuesDestination.safeParse(destination).success) return undefined;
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
    if (item.readable && isGithubIssuesCredential(item))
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
  const block = result.content.find((item) => item.type === "text");
  if (block?.type !== "text" || block.text.length > 256_000) return undefined;
  const parsed = issueDetails.safeParse(JSON.parse(block.text));
  return parsed.success ? parsed.data : undefined;
}

/** The only upstream operation is GitHub's read-only issue_read with method get. */
export async function readGithubIssue(input: {
  token: string;
  repo: GitHubRepo;
  issueNumber: number;
  signal: AbortSignal;
  active: () => boolean;
  knownValues: () => readonly string[];
}) {
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const client = new Client({ name: "agent-rishi-github-issues", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
    requestInit: {
      headers: {
        authorization: `Bearer ${input.token}`,
        "X-MCP-Tools": "issue_read",
        "X-MCP-Readonly": "true",
      },
    },
    fetch: (target, init) => {
      signal.throwIfAborted();
      const url = target instanceof Request ? target.url : String(target);
      if (url !== ENDPOINT || !input.active()) throw new Error("Integration unavailable");
      return fetch(target, { ...init, redirect: "error", signal });
    },
  });
  try {
    const opts = { signal, timeout: TIMEOUT_MS };
    await client.connect(transport, opts);
    const { owner, repo } = input.repo;
    const result = await client.callTool(
      {
        name: "issue_read",
        arguments: { method: "get", owner, repo, issue_number: input.issueNumber },
      },
      undefined,
      opts,
    );
    if (result.isError || !input.active()) throw new Error("Issue read refused");
    const issue = parseIssue(CallToolResultSchema.parse(result));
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
  } finally {
    await client.close();
  }
}
