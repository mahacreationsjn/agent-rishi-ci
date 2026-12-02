import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GITHUB_COMMENT_REQUEST_TOOL,
  GITHUB_COMMENT_TOKEN_ENV,
  GITHUB_ISSUES_TOKEN_ENV,
  githubCommentDestination,
  githubIssuesDestination,
  type InboxItem,
  Project,
} from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type RunningServer, startServer } from "../src";
import { MemorySecretStore } from "../src/services/secrets";
import { sampleSession } from "./helpers";
import { removeTree } from "./support/remove-tree";

const ownerToken = "a".repeat(64);
const token = "github_fixture_write_012345";
const projectId = "p";
const sessionId = "pm";
const repo = {
  owner: "fixture",
  repo: "example",
  remoteUrl: "https://github.com/fixture/example.git",
  defaultBranch: "main",
};
const issueUrl = "https://github.com/fixture/example/issues/17";
const commentUrl = `${issueUrl}#issuecomment-901`;
const comment = { issueNumber: 17, body: "First line\n\nSecond line." };
const caller = {
  role: "pm" as const,
  sessionId,
  projectId,
  caller: "mcp" as const,
  signal: new AbortController().signal,
};
let server: RunningServer;
let root: string;
let path: string;
let secrets: MemorySecretStore;

function open() {
  return startServer({
    port: 0,
    dataDir: join(root, "data"),
    token: ownerToken,
    runner: false,
    secrets,
    github: { sync: false },
    checkSetupOnStart: false,
  });
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "agent-rishi-comment-approval-"));
  path = join(root, "repo");
  mkdirSync(path);
  execFileSync("git", ["-C", path, "init", "--quiet"]);
  execFileSync("git", ["-C", path, "remote", "add", "origin", repo.remoteUrl]);
  secrets = new MemorySecretStore();
  server = await open();
  const now = new Date().toISOString();
  const project = Project.parse({
    id: projectId,
    name: "Fixture",
    slug: "fixture",
    path,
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
    status: "idle" as const,
    scope: { projectId },
  };
  server.store.append([
    { type: "project.created", sessionId: null, payload: { project } },
    { type: "session.created", sessionId, payload: { session } },
  ]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  await removeTree(root);
});

const listed = () =>
  server.services.tools.list("pm", caller).some(({ name }) => name === GITHUB_COMMENT_REQUEST_TOOL);
function grantWrite() {
  const { vault } = server.services;
  const item = vault.create({
    kind: "env-secret",
    name: "GitHub writer",
    envName: GITHUB_COMMENT_TOKEN_ENV,
    value: token,
  });
  return vault.grant({
    itemId: item.id,
    role: "pm",
    projectId,
    destination: githubCommentDestination(repo),
  });
}

async function propose(body = comment.body, number = comment.issueNumber) {
  const result = await server.services.tools.call(
    GITHUB_COMMENT_REQUEST_TOOL,
    { issueNumber: number, body },
    caller,
  );
  expect(result.isError, result.text).toBe(false);
  const { inboxId } = JSON.parse(result.text);
  return server.services.inbox.get(inboxId);
}

const resolve = (item: InboxItem, payload: unknown, bearer = ownerToken) =>
  fetch(`${server.url}/api/inbox/${encodeURIComponent(item.id)}/resolve`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });

const answer = (item: InboxItem, decision = "allow_once", bearer = ownerToken) =>
  resolve(item, { integrationApproval: { requestId: item.requestId, decision } }, bearer);

function mockRemote(
  opts: { revokeDuringRead?: () => void; loseWrite?: boolean; pull?: boolean } = {},
) {
  const realFetch = globalThis.fetch;
  const methods: string[] = [];
  const writes: unknown[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const endpoint = input instanceof Request ? input.url : String(input);
    if (endpoint !== "https://api.githubcopilot.com/mcp/") return realFetch(input, init);
    const headers = new Headers(init?.headers);
    expect(init?.redirect).toBe("error");
    expect(headers.get("Authorization")).toBe(`Bearer ${token}`);
    const { method, id, params } = JSON.parse(String(init?.body));
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    const respond = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize") {
      return respond({
        protocolVersion: params.protocolVersion,
        serverInfo: { name: "fixture", version: "1" },
        capabilities: { tools: {} },
      });
    }
    expect(method).toBe("tools/call");
    methods.push(params.name);
    if (params.name === "issue_read") {
      expect(headers.get("X-MCP-Readonly")).toBe("true");
      opts.revokeDuringRead?.();
      return respond({
        content: [],
        structuredContent: {
          issue: {
            number: 17,
            title: "Original issue",
            state: "open",
            html_url: opts.pull ? issueUrl.replace("/issues/", "/pull/") : issueUrl,
          },
        },
      });
    }
    expect(params.name).toBe("add_issue_comment");
    expect(headers.get("X-MCP-Tools")).toBe("add_issue_comment");
    expect(headers.get("X-MCP-Readonly")).toBe("false");
    writes.push(params.arguments);
    if (opts.loseWrite) throw new Error("Connection lost while delivering comment");
    return respond({ content: [], structuredContent: { id: "901", html_url: commentUrl } });
  });
  return { methods, writes };
}

describe("managed GitHub comment approval", () => {
  it("sends the exact preview once through the owner route and records a receipt", async () => {
    const { vault } = server.services;
    const read = vault.create({
      kind: "env-secret",
      name: "Reader",
      envName: GITHUB_ISSUES_TOKEN_ENV,
      value: "github_fixture_read_00000",
    });
    vault.grant({
      itemId: read.id,
      role: "pm",
      projectId,
      destination: githubIssuesDestination(repo),
    });
    expect(listed()).toBe(false);
    const grant = grantWrite();
    expect(listed()).toBe(true);
    const remote = mockRemote();
    const item = await propose();
    expect(item).toMatchObject({
      status: "open",
      kind: "integration_approval",
      body: comment.body,
      issue: { url: issueUrl },
      integration: { actionKind: "outbound-message", grantId: grant.id, outcome: "pending" },
    });
    const same = await propose();
    expect(same.requestId).toBe(item.requestId);
    expect(remote.methods).toEqual([]);
    const blocked = server.services.mcpTokens.mint(caller);
    expect((await answer(item, "allow_once", blocked)).status).toBe(401);
    expect((await resolve(item, { status: "resolved" })).status).toBe(400);
    const responses = await Promise.all([answer(item), answer(item)]);
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    const receipt = server.services.inbox.get(item.id);
    expect(receipt.integration).toMatchObject({ outcome: "sent", receiptUrl: commentUrl });
    expect(remote.writes).toEqual([
      { owner: "fixture", repo: "example", issue_number: 17, body: comment.body },
    ]);
    expect((await propose()).integration?.outcome).toBe("sent");
    expect(vault.audit({ itemId: grant.itemId, limit: 20 })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "item.used", grantId: grant.id, sessionId }),
      ]),
    );
    expect(JSON.stringify(receipt)).not.toContain(token);
  });

  it("rejects secret text, denial and expired or superseded approvals without sending", async () => {
    grantWrite();
    const remote = mockRemote();
    const secret = await server.services.tools.call(
      GITHUB_COMMENT_REQUEST_TOOL,
      { ...comment, body: `Key: ${token}` },
      caller,
    );
    expect(secret.isError).toBe(true);
    expect(secret.text).not.toContain(token);
    expect(server.services.inbox.list({ kinds: ["integration_approval"] })).toHaveLength(0);
    const denied = await propose("Deny this.");
    expect((await answer(denied, "deny")).status).toBe(200);
    expect((await answer(denied)).status).toBe(409);
    expect((await propose("Deny this.")).integration?.outcome).toBe("denied");

    const item = await propose("This card expires.");
    if (!item.integration) throw new Error("Approval metadata missing");
    server.services.inbox.put({
      ...item,
      integration: { ...item.integration, expiresAt: "2020-01-01T00:00:00.000Z" },
    });
    expect((await answer(item)).status).toBe(409);
    expect(server.services.inbox.get(item.id).integration?.outcome).toBe("expired");
    const renewed = await propose("This card expires.");
    expect(renewed.requestId).not.toBe(item.requestId);
    expect((await answer(item)).status).toBe(409);
    expect(server.services.inbox.get(item.id).requestId).toBe(renewed.requestId);
    expect(remote.methods).toEqual([]);
  });

  it("rechecks the grant after an asynchronous issue lookup before sending", async () => {
    const grant = grantWrite();
    const item = await propose();
    const remote = mockRemote({ revokeDuringRead: () => server.services.vault.revoke(grant.id) });
    expect((await answer(item)).status).toBe(200);
    expect(server.services.inbox.get(item.id).integration?.outcome).toBe("blocked");
    expect(remote.methods).toEqual(["issue_read"]);
    expect(remote.writes).toHaveLength(0);
  });

  it("refuses a pull request conversation for an issue approval", async () => {
    grantWrite();
    const remote = mockRemote({ pull: true });
    const item = await propose();
    expect((await answer(item)).status).toBe(200);
    expect(server.services.inbox.get(item.id).integration?.outcome).toBe("blocked");
    expect(remote.writes).toHaveLength(0);
  });

  it("preserves pending cards and one-time claims across restarts when a response is lost", async () => {
    grantWrite();
    const remote = mockRemote({ loseWrite: true });
    const item = await propose();
    await server.close();
    server = await open();
    expect(server.services.inbox.get(item.id).requestId).toBe(item.requestId);
    expect((await answer(item)).status).toBe(200);
    expect(remote.writes).toHaveLength(1);
    await server.close();
    server = await open();
    expect(server.services.inbox.get(item.id).integration?.outcome).toBe("uncertain");
    expect((await answer(item)).status).toBe(409);
    expect((await propose()).integration?.outcome).toBe("uncertain");
    expect(remote.writes).toHaveLength(1);
  });
});
