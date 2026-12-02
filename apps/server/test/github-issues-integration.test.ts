import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  GITHUB_ISSUE_READ_TOOL,
  GITHUB_ISSUES_TOKEN_ENV,
  githubIssuesDestination,
  Project,
  type TeamSession,
} from "@agent-rishi/contracts";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type RunningServer, startServer } from "../src";
import { vaultGrants } from "../src/db/schema";
import { teamGithubIssuesAccess } from "../src/services/integrations/github-issues";
import { sampleSession } from "./helpers";
import { removeTree } from "./support/remove-tree";

const accessToken = "github_test_token_012345";
const repo = {
  owner: "test",
  repo: "example",
  defaultBranch: "main",
  remoteUrl: "https://github.com/test/example.git",
};
const destination = githubIssuesDestination(repo);
const projectId = "github-project";
const sessionId = "pm-session";
const caller = {
  role: "pm" as const,
  sessionId,
  projectId,
  caller: "mcp" as const,
  signal: new AbortController().signal,
};

let root: string;
let server: RunningServer;
let project: Project;

beforeEach(async () => {
  root = mkdtempSync(`${tmpdir()}/agent-rishi-github-integration-`);
  server = await startServer({
    port: 0,
    dataDir: root,
    token: "a".repeat(64),
    runner: false,
    secrets: "memory",
    checkSetupOnStart: false,
  });
  const now = new Date().toISOString();
  project = Project.parse({
    id: projectId,
    name: "Example",
    slug: "example",
    path: root,
    kind: "github",
    github: repo,
    isGitRepo: true,
    defaultBranch: "main",
    defaultProvider: null,
    autonomy: null,
    timezone: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  });
  const session = {
    ...sampleSession,
    id: sessionId,
    role: "pm" as const,
    projectId,
    status: "running" as const,
    scope: { projectId },
  };
  server.services.store.append([
    { type: "project.created", sessionId: null, payload: { project } },
    { type: "session.created", sessionId, payload: { session } },
  ]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  await removeTree(root);
});

function saveToken() {
  return server.services.vault.create({
    kind: "env-secret",
    name: "Issue integration",
    envName: GITHUB_ISSUES_TOKEN_ENV,
    value: accessToken,
  });
}

function mockGithub(onCall?: () => void, issueUrl = "https://github.com/test/example/issues/17") {
  const realFetch = globalThis.fetch;
  const calls: Array<{ name: string; arguments: unknown }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const endpoint = input instanceof Request ? input.url : String(input);
    if (endpoint !== "https://api.githubcopilot.com/mcp/") return realFetch(input, init);
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe(`Bearer ${accessToken}`);
    expect(headers.get("X-MCP-Readonly")).toBe("true");
    expect(headers.get("X-MCP-Tools")).toBe("issue_read");
    expect(init?.redirect).toBe("error");
    const { method, id, params } = JSON.parse(String(init?.body));
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "initialize") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params.protocolVersion,
          serverInfo: { name: "github-fixture", version: "1" },
          capabilities: { tools: {} },
        },
      });
    }
    expect(method).toBe("tools/call");
    calls.push(params);
    onCall?.();
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: {
        content: [],
        structuredContent: {
          method: "get",
          issue: {
            number: 17,
            state: "open",
            title: "Issue title",
            body: `Echo ${accessToken}`,
            html_url: issueUrl,
          },
        },
      },
    });
  });
  return calls;
}

describe("managed GitHub issue integration", () => {
  it("uses an exact Vault grant to call one fixed read, audits it and hides the token", async () => {
    const { vault, tools } = server.services;
    const item = saveToken();
    expect(() => vault.grant({ itemId: item.id, role: "pm", projectId })).toThrow("GitHub issues");
    expect(tools.list("pm", caller).some(({ name }) => name === GITHUB_ISSUE_READ_TOOL)).toBe(
      false,
    );
    vault.grant({ itemId: item.id, role: "reviewer", projectId, destination });
    vault.grant({
      itemId: item.id,
      role: "pm",
      projectId,
      destination: "mcp:github-issues:test/other",
    });
    expect(tools.list("pm", caller).some(({ name }) => name === GITHUB_ISSUE_READ_TOOL)).toBe(
      false,
    );
    const grant = vault.grant({ itemId: item.id, role: "pm", projectId, destination });
    const listed = tools.list("pm", caller).find(({ name }) => name === GITHUB_ISSUE_READ_TOOL);
    expect(listed?.annotations).toEqual({ readOnlyHint: true });

    const calls = mockGithub();
    const foreign = await tools.call(
      GITHUB_ISSUE_READ_TOOL,
      { issueNumber: 17, repo: "foreign" },
      caller,
    );
    expect(foreign.isError).toBe(true);
    expect(calls).toHaveLength(0);
    const result = await tools.call(GITHUB_ISSUE_READ_TOOL, { issueNumber: 17 }, caller);
    expect(result.isError, result.text).toBe(false);
    expect(result.text).not.toContain(accessToken);
    expect(JSON.parse(result.text)).toMatchObject({
      number: 17,
      state: "open",
      trust: "untrusted",
    });
    expect(calls).toEqual([
      {
        name: "issue_read",
        arguments: { method: "get", owner: "test", repo: "example", issue_number: 17 },
      },
    ]);
    expect(vault.audit({ itemId: item.id, limit: 20 })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "item.used", grantId: grant.id, sessionId }),
      ]),
    );
    server.services.db
      .update(vaultGrants)
      .set({ expiresAt: "2020-01-01T00:00:00.000Z" })
      .where(eq(vaultGrants.id, grant.id))
      .run();
    expect((await tools.call(GITHUB_ISSUE_READ_TOOL, { issueNumber: 17 }, caller)).isError).toBe(
      true,
    );
    expect(calls).toHaveLength(1);
  });

  it("drops data from an in-flight lookup if the owner revokes its grant", async () => {
    const { vault, tools } = server.services;
    const item = saveToken();
    const grant = vault.grant({ itemId: item.id, role: "pm", projectId, destination });
    const calls = mockGithub(() => vault.revoke(grant.id));
    const result = await tools.call(GITHUB_ISSUE_READ_TOOL, { issueNumber: 17 }, caller);
    expect(calls).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain("Issue title");
    expect(result.text).not.toContain(accessToken);
    expect(tools.list("pm", caller).some(({ name }) => name === GITHUB_ISSUE_READ_TOOL)).toBe(
      false,
    );
  });

  it("keeps YAML integration grants separate from model credentials", () => {
    const { vault, connections } = server.services;
    const item = saveToken();
    const team: TeamSession = {
      teamId: "issue-planning",
      runId: "run",
      roleId: "researcher",
      permissions: { rights: ["read-repository"], vaultItemIds: [item.id] },
    };
    expect(connections.teamConnectionAllowed(team, projectId, null)).toBe(true);
    expect(teamGithubIssuesAccess(vault, project, team)).toBe(false);
    vault.grant({ itemId: item.id, role: "researcher", projectId, destination });
    expect(teamGithubIssuesAccess(vault, project, team)).toBe(true);
    expect(teamGithubIssuesAccess(vault, { ...project, id: "other" }, team)).toBe(false);
    expect(teamGithubIssuesAccess(vault, project, { ...team, roleId: "reviewer" })).toBe(false);
  });
});
