import { describe, expect, it } from "vitest";
import {
  CreateVaultGrantRequest,
  githubIssuesDestination,
  IntegrationActionKind,
  ReadGithubIntegrationIssue,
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
});
