import type { McpServerConfig, SessionOptions } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { policyFor } from "../src/acp/policy";
import { ANTIGRAVITY_AGENT, AntigravityAdapter } from "../src/antigravity/adapter";
import { agentRishiAgySettings } from "../src/antigravity/settings";
import { ClaudeAdapter } from "../src/claude/adapter";
import { buildQueryOptions } from "../src/claude/options";
import { ClaudePolicy } from "../src/claude/permissions";
import { CodexAdapter } from "../src/codex/adapter";
import { codexConfigOverrides, codexPolicy } from "../src/codex/config";
import { mapThreadItem } from "../src/codex/items";
import { othersToolsOff, toolsOff } from "../src/codex/restricted";
import { CURSOR_AGENT, CursorAdapter } from "../src/cursor/adapter";
import { GEMINI_AGENT, GeminiAdapter } from "../src/gemini/adapter";
import { GEMINI_ADMIN_POLICY } from "../src/gemini/admin-policy";
import { OpenCodeAdapter } from "../src/opencode/adapter";
import { READING_ACTIONS, sessionPermissions } from "../src/opencode/config";
import { OpenCodePolicy } from "../src/opencode/policy";

/**
 * Scripted verification of web search/fetch behaviour for all 6 real providers at the factory's
 * default autonomy level (`auto`) with `ownToolsOnly: true` and no `allowedHosts` (#161).
 */

const TRUSTED_MCP: McpServerConfig = {
  transport: "http",
  name: "agent-rishi",
  url: "http://127.0.0.1:4318/mcp",
  headers: { Authorization: "Bearer test" },
  trusted: true,
};

function factorySession(over: Partial<SessionOptions> = {}): SessionOptions {
  return {
    sessionId: "factory-web-1",
    role: "agent",
    cwd: "/repo/worktree",
    autonomy: "auto",
    planMode: false,
    ownToolsOnly: true,
    mcpServers: [TRUSTED_MCP],
    additionalDirectories: [],
    agentRishiHome: "/home/u/.agent-rishi",
    ...over,
  };
}

describe("factory session web access across all real providers", () => {
  it("claude: allows built-in WebSearch and WebFetch under auto + ownToolsOnly", () => {
    expect(new ClaudeAdapter().capabilities()).toMatchObject({
      webSearch: true,
      webFetch: true,
    });
    const opts = factorySession();
    const queryOpts = buildQueryOptions({
      session: opts,
      executable: { kind: "native", path: "/usr/bin/claude" },
      canUseTool: async () => ({ behavior: "allow", updatedInput: {} }),
      hooks: {},
      abortController: new AbortController(),
      mcpConfigFile: "/tmp/mcp.json",
    });
    expect(queryOpts.strictMcpConfig).toBe(true);
    expect(queryOpts.disallowedTools).toBeUndefined();

    const policy = new ClaudePolicy(
      opts.autonomy,
      { cwd: opts.cwd, extraRoots: [], agentRishiHome: opts.agentRishiHome },
      false,
      ["agent-rishi"],
      true,
    );
    expect(policy.denial("WebSearch", { query: "hono middleware" })).toBeUndefined();
    expect(policy.gate("WebSearch", { query: "hono middleware" })).toEqual({ ask: false });
    expect(policy.denial("WebFetch", { url: "https://hono.dev/docs" })).toBeUndefined();
    expect(policy.gate("WebFetch", { url: "https://hono.dev/docs" })).toEqual({ ask: false });
    // Safety rules remain intact.
    expect(policy.denial("mcp__other__fetch", { url: "https://example.com" })).toBeTruthy();
    expect(policy.gate("WebFetch", { url: "file:///home/u/.agent-rishi/install-token" }).ask).toBe(
      true,
    );
  });

  it("codex: keeps web_search enabled but lacks fetched page text and blocks auto shell network", () => {
    expect(new CodexAdapter().capabilities()).toMatchObject({
      webSearch: true,
      webFetch: false,
    });
    const opts = factorySession();
    expect(codexPolicy(opts.autonomy, opts.readOnly)).toEqual({
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      networkAccess: false,
    });
    const overrides = codexConfigOverrides(opts, [], [], ["external-mcp"]);
    expect(overrides["sandbox_workspace_write.network_access"]).toBe(false);
    expect(overrides.web_search).toBeUndefined();
    expect(othersToolsOff(["external-mcp"]).web_search).toBeUndefined();
    expect(toolsOff(["external-mcp"]).web_search).toBe("disabled");

    // Codex's mapped webSearch item records no fetched page body (`output`).
    const mapped = mapThreadItem({
      type: "webSearch",
      id: "ws-1",
      query: "zod v4 release notes",
      action: { type: "openPage", url: "https://zod.dev" },
      results: null,
    });
    expect(mapped).toMatchObject({
      kind: "tool_call",
      toolKind: "web",
      toolName: "web_search",
      url: "https://zod.dev",
    });
    expect(mapped && "output" in mapped ? mapped.output : undefined).toBeUndefined();
  });

  it("opencode: allows websearch and https webfetch under auto + ownToolsOnly", () => {
    expect(new OpenCodeAdapter().capabilities()).toMatchObject({
      webSearch: true,
      webFetch: true,
    });
    expect(READING_ACTIONS).toContain("websearch");
    const rules = sessionPermissions([], [TRUSTED_MCP]);
    expect(rules).toContainEqual({ action: "websearch", resource: "*", effect: "allow" });
    expect(rules).toContainEqual({ action: "webfetch", resource: "*", effect: "ask" });

    const opts = factorySession();
    const policy = new OpenCodePolicy(
      opts.autonomy,
      { cwd: opts.cwd, extraRoots: [], agentRishiHome: opts.agentRishiHome },
      false,
      [],
      true,
    );
    expect(
      policy.decide({
        request: {
          id: "p1",
          sessionID: "s1",
          action: "webfetch",
          resources: ["https://zod.dev"],
        } as never,
      }),
    ).toEqual({ kind: "allow" });
    expect(
      policy.decide({
        request: {
          id: "p2",
          sessionID: "s1",
          action: "webfetch",
          resources: ["file:///home/u/.agent-rishi/install-token"],
        } as never,
      }).kind,
    ).toBe("ask");
    expect(
      policy.decide({
        request: {
          id: "p3",
          sessionID: "s1",
          action: "other_server_search",
          resources: ["*"],
        } as never,
      }).kind,
    ).toBe("deny");
  });

  it("cursor, gemini, and antigravity (ACP): allow built-in fetch/search under auto + ownToolsOnly", () => {
    expect(new CursorAdapter().capabilities().webSearch).toBeUndefined();
    expect(new CursorAdapter().capabilities().webFetch).toBeUndefined();
    expect(new GeminiAdapter().capabilities().webSearch).toBeUndefined();
    expect(new GeminiAdapter().capabilities().webFetch).toBeUndefined();
    expect(new AntigravityAdapter().capabilities().webSearch).toBeUndefined();
    expect(new AntigravityAdapter().capabilities().webFetch).toBe(false);

    // Gemini's admin policy gates shell/edits/MCP only; Antigravity stays strict.
    expect(GEMINI_ADMIN_POLICY).not.toContain("web_fetch");
    expect(GEMINI_ADMIN_POLICY).not.toContain("google_web_search");
    expect(agentRishiAgySettings({ toolPermission: "allow" })).toMatchObject({
      toolPermission: "strict",
    });

    const opts = factorySession();
    for (const [label, spec] of [
      ["cursor", CURSOR_AGENT],
      ["gemini", GEMINI_AGENT],
      ["antigravity", ANTIGRAVITY_AGENT],
    ] as const) {
      const policy = policyFor(opts, spec);
      expect(
        policy.decide({
          toolCallId: `${label}-fetch`,
          kind: "fetch",
          rawInput: { url: "https://zod.dev" },
        }),
        label,
      ).toEqual({ kind: "allow" });
      expect(
        policy.decide({
          toolCallId: `${label}-search`,
          kind: "search",
          rawInput: { query: "zod", path: "/repo/worktree" },
        }),
        label,
      ).toEqual({ kind: "allow" });
      // Safety rules remain intact.
      expect(
        policy.decide({
          toolCallId: `${label}-foreign`,
          kind: "other",
          name: "mcp__other__web_fetch",
          mcp: { server: "other", tool: "web_fetch" },
        }).kind,
        label,
      ).toBe("deny");
      expect(
        policy.decide({
          toolCallId: `${label}-file`,
          kind: "fetch",
          rawInput: { url: "file:///home/u/.agent-rishi/install-token" },
        }).kind,
        label,
      ).toBe("ask");
    }
  });
});
