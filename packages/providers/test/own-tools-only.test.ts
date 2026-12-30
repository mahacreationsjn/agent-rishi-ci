import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentEvent,
  type McpServerConfig,
  SessionOptions,
  type SessionOptionsInit,
} from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import type { AcpToolState } from "../src/acp/items";
import { policyFor } from "../src/acp/policy";
import { ApprovalBroker } from "../src/approvals";
import { buildQueryOptions } from "../src/claude/options";
import { ClaudePolicy } from "../src/claude/permissions";
import { handleServerRequest } from "../src/codex/approvals";
import { codexConfigOverrides } from "../src/codex/config";
import type { ServerRequest } from "../src/codex/protocol";
import { GEMINI_AGENT } from "../src/gemini/adapter";
import { sessionPermissions } from "../src/opencode/config";
import { OpenCodePolicy, type PermissionCall } from "../src/opencode/policy";

/**
 * `SessionOptions.ownToolsOnly`: a session nobody watches gets its own tools and Agent Rishi's.
 * An agent CLI also brings what its user has: the connectors of a claude.ai or ChatGPT account
 * (mail, files, chat), their plugins' servers and the ones in their config. At Full, where the
 * factory's agents run, nothing asked before one of those was used.
 */
const cwd = join(tmpdir(), "agent-rishi-own-tools", "worktree");
const agentRishi: McpServerConfig = {
  transport: "http",
  name: "agent-rishi",
  url: "http://127.0.0.1:5000/mcp",
  headers: { Authorization: "Bearer t" },
  trusted: true,
};
const options = (more: Partial<SessionOptionsInit> = {}) =>
  SessionOptions.parse({
    sessionId: "s1",
    role: "agent",
    cwd,
    autonomy: "full",
    mcpServers: [agentRishi],
    ...more,
  });

describe("Claude", () => {
  const build = (session: SessionOptions) =>
    buildQueryOptions({
      session,
      executable: { kind: "native", path: "/usr/bin/claude" },
      canUseTool: async () => ({ behavior: "allow" }),
      hooks: {},
      abortController: new AbortController(),
      mcpConfigFile: "/tmp/mcp.json",
    });
  const policy = (ownToolsOnly?: boolean) =>
    new ClaudePolicy("full", { cwd, extraRoots: [] }, false, ["agent-rishi"], ownToolsOnly);

  it("starts with the servers of the session only", () => {
    expect(build(options({ ownToolsOnly: true })).strictMcpConfig).toBe(true);
    expect(build(options()).strictMcpConfig).toBeUndefined();
  });

  it("refuses another server's tool at Full, never its own or Agent Rishi's", () => {
    const own = policy(true);
    for (const tool of [
      "mcp__claude_ai_Gmail__send_message",
      "mcp__plugin_sales_gmail__create_draft",
      "mcp__agent-rishi-notes__read",
    ]) {
      expect(own.denial(tool, {}), tool).toMatch(/only its own tools and Agent Rishi's/);
    }
    expect(own.denial("mcp__agent-rishi__finish", {})).toBeUndefined();
    expect(own.denial("Bash", { command: "pnpm test" })).toBeUndefined();
    expect(own.denial("Edit", { file_path: join(cwd, "a.ts") })).toBeUndefined();
  });

  it("leaves a session of the user's as it is", () => {
    expect(policy().denial("mcp__claude_ai_Gmail__send_message", {})).toBeUndefined();
    expect(policy().gate("mcp__claude_ai_Gmail__send_message", {})).toEqual({ ask: false });
  });
});

describe("Codex", () => {
  it("switches off the account's apps, the plugins and the user's own servers", () => {
    const config = codexConfigOverrides(
      options({ ownToolsOnly: true }),
      [],
      [],
      ["postgres", "agent-rishi"],
    );
    expect(config).toMatchObject({
      "features.apps": false,
      "features.plugins": false,
      "features.remote_plugin": false,
      "mcp_servers.postgres.enabled": false,
      "mcp_servers.agent-rishi": { url: agentRishi.url },
    });
    expect(config).not.toHaveProperty(["mcp_servers.agent-rishi.enabled"]);
    // Its own tools stay on.
    expect(config).not.toHaveProperty(["features.shell_tool"]);
  });

  it("says which server can't be switched off instead of leaving it on", () => {
    expect(() =>
      codexConfigOverrides(options({ ownToolsOnly: true }), [], [], ["my server"]),
    ).toThrow(/"my server" can't be turned off/);
  });

  it("changes nothing in a session of the user's", () => {
    const config = codexConfigOverrides(options(), []);
    expect(Object.keys(config).filter((k) => /features|enabled/.test(k))).toEqual([]);
  });

  it("declines another server's tool call and form without asking anybody", async () => {
    const ask = (over: object) => {
      const events: AgentEvent[] = [];
      return {
        events,
        answer: handleServerRequest(
          {
            method: "mcpServer/elicitation/request",
            id: 1,
            params: {
              threadId: "t",
              turnId: "u",
              serverName: "postgres",
              mode: "form",
              message: 'Allow the postgres MCP server to run tool "run_query"?',
              requestedSchema: { type: "object", properties: {} },
              ...over,
            },
          } as unknown as ServerRequest,
          {
            broker: new ApprovalBroker((e) => events.push(AgentEvent.parse(e))),
            risk: { cwd: "/w", platform: "linux" },
            autonomy: () => "full",
            ownToolsOnly: true,
            ctx: () => ({ threadId: "s1:thread-root", turnId: "u" }),
            filePaths: () => undefined,
          },
        ),
      };
    };
    const tool = ask({ _meta: { codex_approval_kind: "mcp_tool_call" } });
    expect(await tool.answer).toMatchObject({ action: "decline" });
    expect(tool.events.at(-1)).toMatchObject({
      type: "item.completed",
      item: { status: "declined", decidedBy: "policy" },
    });
    expect(await ask({ _meta: null }).answer).toMatchObject({ action: "decline" });
  });
});

describe("OpenCode", () => {
  const call = (action: string, resources = ["*"]): PermissionCall =>
    ({ request: { action, resources }, toolInput: {} }) as unknown as PermissionCall;
  const last = (action: string, rules: ReturnType<typeof sessionPermissions>) =>
    rules.filter((r) => new RegExp(`^${r.action.replaceAll("*", ".*")}$`).test(action)).at(-1)
      ?.effect;

  it("makes another server's tool ask, and refuses it", () => {
    const rules = sessionPermissions([], [agentRishi]);
    expect(last("gmail_send_message", rules)).toBe("ask");
    expect(last("agent-rishi_finish", rules)).toBe("allow");
    const own = new OpenCodePolicy("full", { cwd, extraRoots: [] }, false, [], true);
    expect(own.decide(call("gmail_send_message"))).toMatchObject({
      kind: "deny",
      message: expect.stringMatching(/only its own tools and Agent Rishi's/),
    });
    expect(own.decide(call("edit", [join(cwd, "a.ts")]))).toEqual({ kind: "allow" });
    expect(own.decide(call("subagent")).kind).not.toBe("deny");
  });

  it("leaves a session of the user's as it is", () => {
    const users = new OpenCodePolicy("full", { cwd, extraRoots: [] });
    expect(users.decide(call("gmail_send_message")).kind).toBe("ask");
  });
});

describe("Gemini CLI, Antigravity CLI and Cursor", () => {
  const other = (more: Partial<AcpToolState>): AcpToolState => ({
    toolCallId: "c",
    kind: "other",
    ...more,
  });
  const own = policyFor(options({ ownToolsOnly: true }));

  it("refuses another server's tool, however the agent names it", () => {
    for (const call of [
      other({ mcp: { server: "gmail", tool: "send_message" } }),
      other({ name: "mcp_gmail_send_message" }),
      other({ name: "mcp__gmail__send_message" }),
      // Cursor doesn't say whose tool it is: it may be another server's.
      other({ title: "gmail: send_message" }),
    ]) {
      expect(own.decide(call), JSON.stringify(call)).toMatchObject({
        kind: "deny",
        message: expect.stringMatching(/only its own tools and Agent Rishi's/),
      });
    }
  });

  it("runs Agent Rishi's tools, the agent's own, commands and edits as before", () => {
    const allowed: AcpToolState[] = [
      other({ mcp: { server: "agent-rishi", tool: "finish" } }),
      other({ name: "save_memory" }),
      { toolCallId: "c", kind: "execute", rawInput: { command: "pnpm test" } },
      { toolCallId: "e", kind: "edit", locations: [{ path: join(cwd, "a.ts") }] },
    ];
    for (const call of allowed) expect(own.decide(call).kind, JSON.stringify(call)).toBe("allow");
  });

  it("lets an agent that names the server of an MCP call use its own tools", () => {
    const gemini = policyFor(options({ ownToolsOnly: true }), GEMINI_AGENT);
    expect(gemini.decide(other({ title: "Activate skill: lint" })).kind).toBe("allow");
    expect(gemini.decide(other({ mcp: { server: "gmail", tool: "x" } })).kind).toBe("deny");
  });

  it("leaves a session of the user's as it is", () => {
    const users = policyFor(options());
    expect(users.decide(other({ mcp: { server: "gmail", tool: "send_message" } })).kind).toBe(
      "allow",
    );
  });
});
