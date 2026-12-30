import { pathToFileURL } from "node:url";
import {
  EVERY_TOOL,
  type McpServerConfig,
  type ReasoningEffort,
  type ToolKindRule,
  type UserInput,
} from "@agent-rishi/contracts";
import { ProviderSessionError } from "../adapter";
import { explicitModel } from "../util/model";
import { pluginConfigPath } from "./plugin";
import type { OcModelRef, OcPermissionRule } from "./protocol";

/**
 * The inline config (`OPENCODE_CONFIG_CONTENT`) for a session's server, layered over the
 * user's own OpenCode config: Agent Rishi's MCP servers and the env-guard plugin.
 */
export function openCodeConfig(opts: {
  mcpServers: readonly McpServerConfig[];
  pluginDir?: string;
}): Record<string, unknown> {
  const servers: Record<string, unknown> = {};
  for (const server of opts.mcpServers) servers[mcpName(server.name)] = mcpServerConfig(server);
  return {
    ...(opts.pluginDir ? { plugins: [pluginConfigPath(opts.pluginDir)] } : {}),
    ...(opts.mcpServers.length ? { mcp: { servers } } : {}),
  };
}

/** MCP server names become tool-name prefixes (`<server>_<tool>`); keep them simple. */
export function mcpName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, "_");
}

/**
 * One MCP server in OpenCode's v2 config. `codemode: false` lists the tools directly instead
 * of behind OpenCode's `execute` tool, so Agent Rishi's tools show up (and are approved) as
 * themselves. `oauth: false`: the headers carry Agent Rishi's bearer token.
 */
export function mcpServerConfig(server: McpServerConfig): Record<string, unknown> {
  if (server.transport === "http") {
    return {
      type: "remote",
      url: server.url,
      ...(server.headers ? { headers: server.headers } : {}),
      oauth: false,
      codemode: false,
      ...(server.toolTimeoutSec ? { timeout: server.toolTimeoutSec * 1000 } : {}),
    };
  }
  return {
    type: "local",
    command: [server.command, ...server.args],
    ...(server.env ? { environment: server.env } : {}),
    codemode: false,
  };
}

/**
 * The session's permission rules (appended after the agent's own, and the last match wins).
 * Every edit, command, read, path outside the worktree and web fetch asks, and Agent Rishi decides each
 * ask with its own policy (`OpenCodePolicy`): approved on the spot, refused, or shown to the
 * user. An autonomy change applies from the next tool call.
 */
export const SESSION_PERMISSIONS: readonly OcPermissionRule[] = [
  { action: "edit", resource: "*", effect: "ask" },
  { action: "shell", resource: "*", effect: "ask" },
  { action: "external_directory", resource: "*", effect: "ask" },
  { action: "webfetch", resource: "*", effect: "ask" },
  // Reads and content searches: nearly all are answered on the spot, but only Agent Rishi knows
  // which files are secrets, logins and its own.
  { action: "read", resource: "*", effect: "ask" },
  { action: "grep", resource: "*", effect: "ask" },
];

/** OpenCode's own tools that change nothing: a read-only session runs them without asking. */
export const READING_ACTIONS: readonly string[] = [
  "glob",
  "list",
  "lsp",
  "todoread",
  "todowrite",
  "question",
  "skill",
  "subagent",
  "websearch",
  "codesearch",
];

/**
 * OpenCode's permission name for an MCP tool: `<server>_<tool>`, each part as OpenCode writes
 * it (`mcpName`); `*` for every tool of the server.
 */
export function mcpPermission(server: string, tool: string): string {
  return `${mcpName(server)}_${tool === EVERY_TOOL ? "*" : mcpName(tool)}`;
}

/**
 * The session's rules with the owner's tool kinds (`docs/foundation.md` §7): each declared tool
 * asks too, after the user's own rules (the last match wins), so Agent Rishi's policy sends it to
 * the owner whatever OpenCode's config allows.
 *
 * A read-only session, and one with only its own tools (`guarded`: the MCP servers Agent Rishi gave
 * it), asks about every tool but OpenCode's own reading ones and those of its trusted servers, and
 * the policy refuses it: nothing says what such a tool (another MCP server's, one the repository
 * defines) does.
 */
export function sessionPermissions(
  toolKinds: readonly ToolKindRule[] = [],
  guarded: readonly McpServerConfig[] | false = false,
): OcPermissionRule[] {
  if (toolKinds.length === 0 && !guarded) return [...SESSION_PERMISSIONS];
  const all = (action: string, effect: "ask" | "allow") => ({ action, resource: "*", effect });
  return [
    // First: the rules below are about single tools.
    ...(guarded
      ? [
          all("*", "ask"),
          ...READING_ACTIONS.map((action) => all(action, "allow")),
          ...guarded
            .filter((s) => s.transport === "http" && s.trusted)
            .map((s) => all(mcpPermission(s.name, EVERY_TOOL), "allow")),
        ]
      : []),
    ...SESSION_PERMISSIONS,
    // Code Mode off (OpenCode then lists every MCP tool directly): each call is a permission
    // request of its own, the way Agent Rishi checks declared tools.
    { action: "execute", resource: "*", effect: "deny" as const },
    ...toolKinds.map((r) => all(mcpPermission(r.server, r.tool), "ask")),
  ];
}

/**
 * An Agent Rishi model id (`<providerID>/<modelID>`, as `opencode run -m` takes it) as an OpenCode
 * model reference; undefined for "default" (OpenCode's configured model). The model id itself
 * may contain slashes (`lmstudio/openai/gpt-oss-20b`). Throws for an id without a provider
 * (`Worker`): leaving it out would run OpenCode's default model without saying so.
 */
export function modelRef(
  model: string | null | undefined,
  variant?: string,
): OcModelRef | undefined {
  const id = explicitModel(model);
  if (!id) return undefined;
  const slash = id.indexOf("/");
  if (slash <= 0 || slash === id.length - 1) {
    throw new ProviderSessionError(
      "invalid_model",
      `OpenCode model "${id}" needs its provider: use <providerID>/<modelID>, the form \`opencode run -m\` takes`,
    );
  }
  return {
    providerID: id.slice(0, slash),
    id: id.slice(slash + 1),
    ...(variant ? { variant } : {}),
  };
}

/** The Agent Rishi model id for an OpenCode model reference. */
export function modelId(ref: Pick<OcModelRef, "providerID" | "id">): string {
  return `${ref.providerID}/${ref.id}`;
}

/**
 * Agent Rishi effort -> OpenCode variant. Variants are per model; an effort the model doesn't
 * offer falls back to the closest one below it, then above it, else the model's default.
 */
export function openCodeVariant(
  effort: ReasoningEffort | null | undefined,
  supported?: readonly ReasoningEffort[],
): string | undefined {
  if (!effort) return undefined;
  if (!supported) return effort;
  if (supported.includes(effort)) return effort;
  const order: ReasoningEffort[] = ["minimal", "low", "medium", "high", "xhigh", "max"];
  const at = order.indexOf(effort);
  for (let i = at - 1; i >= 0; i--)
    if (supported.includes(order[i] as ReasoningEffort)) return order[i];
  for (let i = at + 1; i < order.length; i++)
    if (supported.includes(order[i] as ReasoningEffort)) return order[i];
  return undefined;
}

/** `POST /session/:id/prompt` body for an Agent Rishi `UserInput`. */
export interface OcPromptBody {
  text: string;
  files?: { uri: string; name?: string }[];
  delivery?: "steer" | "queue";
}

/** Agent Rishi input -> prompt body. Files and images go as `file://` or `data:` URIs. */
export function toPromptBody(input: UserInput, delivery?: "steer" | "queue"): OcPromptBody {
  const files: { uri: string; name?: string }[] = [];
  for (const attachment of input.attachments) {
    if (attachment.type === "file") {
      files.push({
        uri: pathToFileURL(attachment.path).href,
        ...(attachment.name ? { name: attachment.name } : {}),
      });
      continue;
    }
    const source = attachment.source;
    if (source.type === "path") files.push({ uri: pathToFileURL(source.path).href });
    else if (source.type === "base64")
      files.push({ uri: `data:${attachment.mediaType};base64,${source.data}` });
    else
      throw new Error("Artifact attachments must be resolved to a path or base64 before sending");
  }
  return {
    text: input.text,
    ...(files.length ? { files } : {}),
    ...(delivery ? { delivery } : {}),
  };
}
