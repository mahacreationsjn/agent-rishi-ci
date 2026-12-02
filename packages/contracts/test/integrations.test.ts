import { describe, expect, it } from "vitest";
import {
  CreateVaultGrantRequest,
  githubCommentDestination,
  githubIssuesDestination,
  IntegrationActionKind,
  IntegrationApproval,
  ReadGithubIntegrationIssue,
  RequestGithubComment,
  ResolveInboxRequest,
} from "../src";

describe("managed integration contracts", () => {
  it("round-trips a repository-bound grant and distinguishes reads from approval kinds", () => {
    const grant = {
      destination: githubIssuesDestination({ owner: "Example", repo: "Product.v2" }),
      itemId: `vlt_${"a".repeat(32)}`,
      role: "researcher",
      projectId: "project",
      expiresAt: null,
    };
    expect(grant.destination).toBe("mcp:github-issues:example/product.v2");
    expect(CreateVaultGrantRequest.parse(JSON.parse(JSON.stringify(grant)))).toEqual(grant);
    expect(IntegrationActionKind.parse("read")).toBe("read");
    expect(IntegrationActionKind.parse("publish")).toBe("publish");
    expect(
      CreateVaultGrantRequest.safeParse({ ...grant, destination: "mcp:github-issues:example/.." })
        .success,
    ).toBe(false);
    expect(ReadGithubIntegrationIssue.safeParse({ issueNumber: 1, owner: "other" }).success).toBe(
      false,
    );
  });

  it("round-trips an exact one-time comment approval and literal preview text", () => {
    const decision = { integrationApproval: { requestId: "request-42", decision: "allow_once" } };
    expect(ResolveInboxRequest.parse(JSON.parse(JSON.stringify(decision)))).toEqual({
      ...decision,
      status: "resolved",
    });
    const card = {
      actionKind: "outbound-message",
      destination: githubCommentDestination({ owner: "Example", repo: "Product.v2" }),
      grantId: "grant",
      credentialRevision: "2026-12-02T01:02:03.000Z",
      expiresAt: "2026-12-02T01:17:03.000Z",
      outcome: "pending",
    };
    expect(IntegrationApproval.parse(JSON.parse(JSON.stringify(card)))).toEqual(card);
    const body = "  Preserve this.\n\nSecond line. ";
    expect(RequestGithubComment.parse({ issueNumber: 4, body }).body).toBe(body);
    expect(
      ResolveInboxRequest.safeParse({
        integrationApproval: { requestId: "request-42", decision: "allow_for_session" },
      }).success,
    ).toBe(false);
  });
});
