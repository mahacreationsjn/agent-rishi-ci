import { createHash, randomUUID } from "node:crypto";
import type {
  InboxItem,
  IntegrationApproval,
  IntegrationApprovalDecision,
  RequestGithubComment,
} from "@agent-rishi/contracts";
import { z } from "zod";
import { ToolError } from "../../mcp/define";
import type { AppServices } from "../container";
import { conflict, notFound } from "../errors";
import { githubIssueGrant, readGithubIssue } from "./github-issues";
import { callGithubMcp, type GithubMcpAccess, githubTextResult } from "./github-mcp";

const APPROVAL_MS = 15 * 60_000;
const KIND = "integration_approval";

type CommentCard = InboxItem & {
  projectId: string;
  sessionId: string;
  requestId: string;
  issue: NonNullable<InboxItem["issue"]>;
  body: string;
  integration: IntegrationApproval;
};

function isCommentCard(item: InboxItem | undefined): item is CommentCard {
  return Boolean(
    item?.kind === KIND &&
      item.projectId &&
      item.sessionId &&
      item.requestId &&
      item.issue &&
      item.body &&
      item.integration,
  );
}

export function githubCommentAccess(
  services: AppServices,
  sessionId: string | null,
  projectId: string | null,
) {
  if (!sessionId || !projectId) return undefined;
  const session = services.sessionRepo.find(sessionId)?.session;
  if (
    session?.role !== "pm" ||
    session.team ||
    session.projectId !== projectId ||
    session.archivedAt ||
    session.status === "stopped" ||
    session.status === "failed" ||
    session.status === "completed"
  )
    return undefined;
  return githubIssueGrant(
    services.vault,
    services.projects.get(projectId),
    "pm",
    undefined,
    "comment",
  );
}

function cardId(projectId: string, destination: string, issue: number, body: string): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([projectId, destination, issue, body]))
    .digest("hex");
  return `integration-comment:${hash}`;
}

function containsSecret(services: AppServices, body: string): boolean {
  return services.vault.knownValues().some((value) => body.includes(value));
}

export function requestGithubComment(
  services: AppServices,
  sessionId: string,
  projectId: string | null,
  input: RequestGithubComment,
) {
  const access = githubCommentAccess(services, sessionId, projectId);
  if (!access) throw new ToolError("This project PM needs a GitHub comment grant.");
  if (containsSecret(services, input.body)) {
    throw new ToolError("Remove Vault values from the proposed comment.");
  }
  const { projectId: scopedProjectId, destination } = access.scope;
  const { owner, repo } = access.repo;
  const id = cardId(scopedProjectId, destination, input.issueNumber, input.body);
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + APPROVAL_MS).toISOString();
  services.store.appendFrom((reader) => {
    const prior = reader.getInbox(id);
    if (prior && (!isCommentCard(prior) || !canReplace(services, prior, createdAt))) return [];
    const item: CommentCard = {
      id,
      kind: KIND,
      status: "open",
      priority: "normal",
      notify: "needs_you",
      title: `Approve GitHub comment on ${owner}/${repo} #${input.issueNumber}`,
      body: input.body,
      projectId: scopedProjectId,
      sessionId,
      requestId: randomUUID(),
      threadId: null,
      itemId: null,
      pr: null,
      automationRunId: null,
      issue: {
        number: input.issueNumber,
        url: `https://github.com/${owner}/${repo}/issues/${input.issueNumber}`,
      },
      integration: {
        actionKind: "outbound-message",
        destination,
        grantId: access.grant.id,
        credentialRevision: access.credentialRevision,
        expiresAt:
          access.grant.expiresAt && access.grant.expiresAt < expiresAt
            ? access.grant.expiresAt
            : expiresAt,
        outcome: "pending",
      },
      createdAt,
      updatedAt: createdAt,
      resolvedAt: null,
      resolution: null,
    };
    return [{ type: prior ? "inbox.updated" : "inbox.created", sessionId, payload: { item } }];
  });
  const current = services.inbox.get(id);
  if (!isCommentCard(current)) throw new ToolError("The approval could not be recorded.");
  return {
    inboxId: id,
    status: current.integration.outcome,
    issueUrl: current.issue.url,
    ...(current.integration.receiptUrl ? { commentUrl: current.integration.receiptUrl } : {}),
  };
}

function canReplace(services: AppServices, card: CommentCard, now: string): boolean {
  const { outcome, expiresAt } = card.integration;
  if (outcome === "blocked" || outcome === "expired") return true;
  return outcome === "pending" && (expiresAt <= now || !pendingAccess(services, card));
}

function pendingAccess(services: AppServices, card: CommentCard) {
  const access = githubCommentAccess(services, card.sessionId, card.projectId);
  if (
    !access ||
    access.scope.destination !== card.integration.destination ||
    access.grant.id !== card.integration.grantId ||
    access.credentialRevision !== card.integration.credentialRevision ||
    card.issue.url !==
      `https://github.com/${access.repo.owner}/${access.repo.repo}/issues/${card.issue.number}` ||
    card.id !== cardId(card.projectId, access.scope.destination, card.issue.number, card.body) ||
    containsSecret(services, card.body)
  )
    return undefined;
  return access;
}

type Outcome = IntegrationApproval["outcome"];

function settle(
  card: CommentCard,
  outcome: Exclude<Outcome, "pending">,
  note: string,
  receiptUrl?: string,
): CommentCard {
  const at = new Date().toISOString();
  return {
    ...card,
    status: "resolved",
    resolvedAt: card.resolvedAt ?? at,
    updatedAt: at,
    integration: { ...card.integration, outcome, ...(receiptUrl ? { receiptUrl } : {}) },
    resolution: { by: "agent-rishi", note },
  };
}

const unavailable = "The comment was not sent. Its issue or permission could not be confirmed.";
const unconfirmed =
  "Approval was used. Delivery is unconfirmed. Check the issue before trying again.";

function claim(
  services: AppServices,
  id: string,
  answer: IntegrationApprovalDecision,
): CommentCard {
  services.store.appendFrom((reader) => {
    const card = reader.getInbox(id);
    if (!isCommentCard(card)) throw notFound("No integration approval for this item");
    if (
      card.requestId !== answer.requestId ||
      card.status !== "open" ||
      card.integration.outcome !== "pending"
    ) {
      throw conflict(
        "This integration approval is no longer current",
        "stale_integration_approval",
      );
    }
    const next =
      card.integration.expiresAt <= new Date().toISOString()
        ? settle(card, "expired", "Approval expired before the comment was sent.")
        : answer.decision === "deny"
          ? settle(card, "denied", "The owner denied sending this comment.")
          : pendingAccess(services, card)
            ? settle(card, "uncertain", unconfirmed)
            : settle(card, "blocked", unavailable);
    return [{ type: "inbox.updated", sessionId: card.sessionId, payload: { item: next } }];
  });
  const claimed = services.inbox.get(id);
  if (!isCommentCard(claimed)) throw new Error("Missing claimed integration approval");
  return claimed;
}

const receipt = z.object({
  id: z.union([z.string().regex(/^[1-9]\d*$/), z.int().positive().transform(String)]),
  html_url: z.string().optional(),
  url: z.string().optional(),
});
function receiptUrl(target: string, data: unknown): string | undefined {
  const parsed = receipt.safeParse(data);
  if (!parsed.success) return undefined;
  const url = `${target}#issuecomment-${parsed.data.id}`;
  return (parsed.data.html_url ?? parsed.data.url)?.toLowerCase() === url.toLowerCase()
    ? url
    : undefined;
}

/** Only the authenticated owner HTTP route calls this. The durable claim precedes all I/O. */
export async function decideGithubComment(
  services: AppServices,
  id: string,
  answer: IntegrationApprovalDecision,
): Promise<InboxItem> {
  const card = claim(services, id, answer);
  if (card.integration.outcome === "expired") {
    throw conflict("The integration approval expired", "stale_integration_approval");
  }
  if (card.integration.outcome !== "uncertain") return card;
  let dispatched = false;
  let url: string | undefined;
  try {
    const candidate = pendingAccess(services, card);
    if (!candidate) throw new Error("Approval unavailable");
    const token = services.vault.use(candidate.grant.itemId, {
      ...candidate.scope,
      grantId: candidate.grant.id,
      sessionId: card.sessionId,
    });
    const access: GithubMcpAccess = {
      token,
      signal: AbortSignal.timeout(30_000),
      active: () =>
        Boolean(
          card.integration.expiresAt > new Date().toISOString() &&
            pendingAccess(services, card) &&
            services.vault.knownValues().includes(token),
        ),
    };
    await readGithubIssue({
      ...access,
      repo: candidate.repo,
      issueNumber: card.issue.number,
      knownValues: () => services.vault.knownValues(),
    });
    const { owner, repo } = candidate.repo;
    const posted = await callGithubMcp(
      access,
      "add_issue_comment",
      {
        owner,
        repo,
        issue_number: card.issue.number,
        body: card.body,
      },
      () => {
        dispatched = true;
      },
    );
    url =
      receiptUrl(card.issue.url, posted.structuredContent) ??
      receiptUrl(card.issue.url, githubTextResult(posted));
  } catch {
    // Errors after the transport handoff are ambiguous. Keep the claim without replaying it.
  }
  if (url) return services.inbox.put(settle(card, "sent", "GitHub confirmed the comment.", url));
  if (!dispatched) return services.inbox.put(settle(card, "blocked", unavailable));
  return card;
}

/** Close expired previews from the Inbox, including ones left during a restart. */
export function expireGithubComments(services: AppServices): void {
  const now = new Date().toISOString();
  const expired = services.inbox
    .list({ kinds: [KIND] })
    .filter(
      (item) =>
        isCommentCard(item) &&
        item.integration.outcome === "pending" &&
        item.integration.expiresAt <= now,
    );
  if (!expired.length) return;
  services.store.appendFrom((reader) =>
    expired.flatMap(({ id, requestId }) => {
      const card = reader.getInbox(id);
      if (
        !isCommentCard(card) ||
        card.requestId !== requestId ||
        card.status !== "open" ||
        card.integration.outcome !== "pending"
      )
        return [];
      const item = settle(card, "expired", "Approval expired before the comment was sent.");
      return [{ type: "inbox.updated" as const, sessionId: card.sessionId, payload: { item } }];
    }),
  );
}
