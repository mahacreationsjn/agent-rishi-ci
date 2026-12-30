import type { ServerRequest } from "./protocol";
import type { JsonValue } from "./protocol/serde_json/JsonValue";
import { CodexRpcError } from "./rpc";

/**
 * Codex without tools, for calls that only need the model's answer (the utility model, images):
 * they read text other people wrote, and nobody watches or approves what the turn does.
 */

/** What gives the model a tool, runs something or reads the user's files. */
const OFF = [
  "shell_tool",
  "unified_exec",
  "view_image",
  "apps",
  "plugins",
  "remote_plugin",
  "tool_suggest",
  "skill_search",
  "browser_use",
  "computer_use",
  "code_mode_host",
  "multi_agent",
  "goals",
  "hooks",
] as const;

/**
 * Config overrides that switch every tool off, the user's MCP servers (`mcpServers`) one by one:
 * an empty `mcp_servers` table merges and removes none. Throws for a server whose name can't be
 * written as a key, since it would stay on.
 */
export function toolsOff(mcpServers: readonly string[]): Record<string, JsonValue> {
  const config: Record<string, JsonValue> = { web_search: "disabled" };
  for (const feature of OFF) config[`features.${feature}`] = false;
  return { ...config, ...serversOff(mcpServers) };
}

/** Config overrides that switch these MCP servers off. Throws as `toolsOff` does. */
function serversOff(mcpServers: readonly string[]): Record<string, JsonValue> {
  const config: Record<string, JsonValue> = {};
  for (const name of mcpServers) {
    if (!/^[\w-]+$/.test(name)) {
      throw new Error(
        `Codex's MCP server "${name}" can't be turned off for this call: rename it in Codex's config.toml, using letters, digits, "-" and "_"`,
      );
    }
    config[`mcp_servers.${name}.enabled`] = false;
  }
  return config;
}

/**
 * Config overrides that leave a session its own tools (`SessionOptions.ownToolsOnly`): the apps
 * of the user's ChatGPT account, their plugins and the MCP servers they configured are off.
 */
export function othersToolsOff(mcpServers: readonly string[]): Record<string, JsonValue> {
  return {
    "features.apps": false,
    "features.plugins": false,
    "features.remote_plugin": false,
    ...serversOff(mcpServers),
  };
}

/** The names of the MCP servers Codex has configured, from `config/read`. */
export async function configuredServers(
  request: <T>(method: "config/read", params: { cwd: string }) => Promise<T>,
  cwd: string,
): Promise<string[]> {
  const { config } = await request<{ config: Record<string, unknown> }>("config/read", { cwd });
  return Object.keys((config.mcp_servers as Record<string, unknown> | null) ?? {});
}

/** Refuse whatever app-server asks: such a call, and a session that closes, approves nothing. */
export async function denyServerRequest(request: ServerRequest): Promise<unknown> {
  switch (request.method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { decision: "decline" };
    case "item/permissions/requestApproval":
      return { permissions: {}, scope: "turn" };
    case "item/tool/requestUserInput":
      return { answers: {} };
    case "mcpServer/elicitation/request":
      return { action: "decline", content: null, _meta: null };
    case "execCommandApproval":
    case "applyPatchApproval":
      return { decision: { denied: { rejection: "Agent Rishi runs no tools here" } } };
    default:
      throw new CodexRpcError(-32601, `Agent Rishi does not handle ${request.method}`);
  }
}
