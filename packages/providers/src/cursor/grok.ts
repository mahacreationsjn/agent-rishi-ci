import { type Dirent, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { SessionOptions } from "@agent-rishi/contracts";
import type { AcpAgentSpec, AcpExtensions } from "../acp/extensions";
import type { AcpToolFacts } from "../acp/items";
import type { AcpPromptResult, AcpToolCall } from "../acp/protocol";
import { findGitRoot } from "../claude/notes-dirs";
import {
  agentRishiCredentialCopies,
  agentRishiCredentialFiles,
  agentRishiSecretFolders,
} from "../policy/agent-rishi-home";
import { LOGIN_FILE_NAMES } from "../policy/login-names";
import { isInside, type PathContext, samePath } from "../policy/paths";
import { providerLoginFolders } from "../policy/provider-logins";
import { count as int, str } from "../util/text";
import { cursorAllowListNotice } from "./allow-list";
import { cursorLoginMessage } from "./detect";

/** User-facing name for the `cursor` provider now that Cursor has been renamed to Grok Build. */
export const GROK_PROVIDER_LABEL = "Grok Build (formerly Cursor)";

/**
 * Environment variables that disable Grok Build's automatic loading of the user's Claude Code and
 * Cursor rules, skills, agents, MCP servers and hooks for one process (`ownToolsOnly` sessions).
 */
export const GROK_COMPAT_DISABLE_ENV: Readonly<Record<string, string>> = {
  GROK_CLAUDE_SKILLS_ENABLED: "false",
  GROK_CLAUDE_RULES_ENABLED: "false",
  GROK_CLAUDE_AGENTS_ENABLED: "false",
  GROK_CLAUDE_MCPS_ENABLED: "false",
  GROK_CLAUDE_HOOKS_ENABLED: "false",
  GROK_CURSOR_SKILLS_ENABLED: "false",
  GROK_CURSOR_RULES_ENABLED: "false",
  GROK_CURSOR_AGENTS_ENABLED: "false",
  GROK_CURSOR_MCPS_ENABLED: "false",
  GROK_CURSOR_HOOKS_ENABLED: "false",
};

/**
 * Grok Build ends a prompt on a refused permission request with `stopReason: "cancelled"` and
 * `_meta.cancellationCategory: "PermissionRejected"`.
 */
export function isGrokRefusalStop(result: AcpPromptResult): boolean {
  return (
    result.stopReason === "cancelled" && result._meta?.cancellationCategory === "PermissionRejected"
  );
}

/** Split `<server>__<tool>` into its server and tool names. */
function splitMcpName(value: string): { server: string; tool: string } | undefined {
  const trimmed = value.trim();
  const at = trimmed.indexOf("__");
  if (at <= 0 || at + 2 >= trimmed.length) return undefined;
  return { server: trimmed.slice(0, at), tool: trimmed.slice(at + 2) };
}

/**
 * Extract MCP server and tool identity from Grok Build tool calls. Grok Build marks MCP calls with
 * `_meta["x.ai/tool"].name === "use_tool"` and names them `<server>__<tool>`.
 */
export function grokToolFacts(call: AcpToolCall): AcpToolFacts | undefined {
  const vendor = call._meta?.["x.ai/tool"] as { name?: unknown } | undefined;
  if (vendor?.name !== "use_tool") return undefined;
  const named = (call as { name?: unknown }).name;
  for (const candidate of [
    typeof named === "string" ? named : undefined,
    call.title ?? undefined,
    str(call.rawInput, "name"),
    str(call.rawInput, "tool"),
  ]) {
    if (!candidate) continue;
    const mcp = splitMcpName(candidate);
    if (mcp) return { mcp };
  }
  return undefined;
}

/**
 * Extract token counts from Grok Build's `session/prompt` result (`_meta.usage`), where
 * `inputTokens` includes cached tokens and two fields use Grok Build's own names:
 * `cacheCreationTokens` (`cachedWriteTokens`) and `reasoningTokens` (`thoughtTokens`).
 * Negative, missing, or non-numeric counts are left out.
 */
export function grokPromptUsage(result: AcpPromptResult): AcpPromptResult["usage"] | undefined {
  const raw = result._meta?.usage;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const inputTokens = int(record.inputTokens);
  const outputTokens = int(record.outputTokens);
  const cachedReadTokens = int(record.cachedReadTokens);
  const cachedWriteTokens = int(record.cacheCreationTokens);
  const thoughtTokens = int(record.reasoningTokens);
  const usage: NonNullable<AcpPromptResult["usage"]> = {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
  };
  return Object.keys(usage).length ? usage : undefined;
}

/**
 * Grok Build ACP extensions. Unconfirmed `_x.ai/*` question, plan, todo and subagent extensions
 * are intentionally left out until their protocol schemas are documented. `saysWhose: false`
 * keeps unknown `other`-kind tools refused under `ownToolsOnly` unless identified as Agent Rishi's.
 */
export const grokExtensions: AcpExtensions = {
  toolCall: grokToolFacts,
  promptUsage: grokPromptUsage,
  saysWhose: false,
};

function globPath(value: string): string {
  return value.replace(/\\/g, "/");
}

/**
 * Collect paths under `home` that lie outside every `own` folder, so denying them never blocks
 * reading the session's own worktree or artifacts (Grok Build evaluates `deny` before `allow`).
 */
function nonOwnedHomePaths(home: string, own: readonly string[], ctx: PathContext): string[] {
  const out: string[] = [];
  const stack = [home];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir || visited.has(dir)) continue;
    visited.add(dir);
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (own.some((root) => samePath(full, root, ctx) || isInside(full, root, ctx))) continue;
      if (entry.isDirectory() && own.some((root) => isInside(root, full, ctx))) {
        stack.push(full);
      } else {
        out.push(entry.isDirectory() ? `${globPath(full)}/**` : globPath(full));
      }
    }
  }
  return out;
}

/**
 * Build `Read(<pattern>)` deny rules for Grok Build from the existing exported lists in
 * `packages/providers/src/policy`: Agent Rishi's home (preserving the session's own folders when
 * they sit inside it), its credential files/copies/secret folders, and the agent CLIs' login
 * folders and file names.
 *
 * Note: `SECRET_BASENAMES` and `SECRET_EXTENSIONS` in `policy/secret-paths.ts` are not currently
 * exported and `policy/` is kept unchanged here; general repo secret basenames (`.env`, `*.pem`)
 * are left as a follow-up rather than duplicating those lists.
 */
export function grokDenyPatterns(
  opts: Pick<
    SessionOptions,
    "cwd" | "additionalDirectories" | "agentRishiHome" | "artifactsDir" | "env"
  > & { home?: string },
): string[] {
  const ctx: PathContext = {
    cwd: opts.cwd,
    extraRoots: opts.additionalDirectories,
    home: opts.home ?? homedir(),
    env: opts.env ?? process.env,
    ...(opts.agentRishiHome ? { agentRishiHome: opts.agentRishiHome } : {}),
    ...(opts.artifactsDir ? { artifactsDir: opts.artifactsDir } : {}),
  };
  const patterns: string[] = [];
  if (opts.agentRishiHome) {
    const home = path.resolve(opts.agentRishiHome);
    const own = [
      opts.cwd,
      ...(opts.additionalDirectories ?? []),
      ...(opts.artifactsDir ? [opts.artifactsDir] : []),
    ]
      .filter((dir): dir is string => Boolean(dir))
      .map((dir) => path.resolve(dir));
    const hasOwnInside = own.some((dir) => isInside(dir, home, ctx) && !samePath(dir, home, ctx));
    if (!hasOwnInside) {
      patterns.push(`${globPath(home)}/**`);
    } else {
      patterns.push(...nonOwnedHomePaths(home, own, ctx));
    }
  }
  for (const file of agentRishiCredentialFiles(ctx)) patterns.push(globPath(file));
  for (const copy of agentRishiCredentialCopies(ctx)) patterns.push(`${globPath(copy)}*`);
  for (const folder of agentRishiSecretFolders(ctx)) patterns.push(`${globPath(folder)}/**`);
  for (const folder of providerLoginFolders(ctx)) patterns.push(`${globPath(folder)}/**`);
  for (const name of LOGIN_FILE_NAMES) patterns.push(`**/${name}`);
  return [...new Set(patterns)].map((pattern) => `Read(${pattern})`);
}

/**
 * Every file Grok Build loads MCP servers from: its own `config.toml` and `.mcp.json` in each
 * folder from `cwd` up to the repository's root, Cursor's, and the user's own. Claude Code's are
 * left out where the session switches them off (`GROK_COMPAT_DISABLE_ENV`).
 */
function grokMcpConfigFiles(cwd: string, opts: SessionOptions, home: string): string[] {
  const root = findGitRoot(cwd) ?? path.resolve(cwd);
  const folders: string[] = [];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    folders.push(dir);
    if (dir === root || dir === path.dirname(dir)) break;
  }
  const grokHome = opts.env?.GROK_HOME || process.env.GROK_HOME || path.join(home, ".grok");
  return [
    ...folders.flatMap((dir) => [
      path.join(dir, ".grok", "config.toml"),
      path.join(dir, ".mcp.json"),
      path.join(dir, ".cursor", "mcp.json"),
    ]),
    path.join(grokHome, "config.toml"),
    path.join(home, ".cursor", "mcp.json"),
    ...(opts.ownToolsOnly ? [] : [path.join(home, ".claude.json")]),
  ];
}

/**
 * Build the `AcpAgentSpec` for Grok Build (`grok acp`). `--deny` flags are placed before `acp`;
 * `--always-approve`, `--yolo` and `yoloMode` are never used.
 */
export function grokAgentSpec(opts: SessionOptions, extra: { home?: string } = {}): AcpAgentSpec {
  const denyArgs = grokDenyPatterns({
    cwd: opts.cwd,
    additionalDirectories: opts.additionalDirectories,
    ...(opts.agentRishiHome ? { agentRishiHome: opts.agentRishiHome } : {}),
    ...(opts.artifactsDir ? { artifactsDir: opts.artifactsDir } : {}),
    ...(opts.env ? { env: opts.env } : {}),
    ...(extra.home ? { home: extra.home } : {}),
  }).flatMap((pattern) => ["--deny", pattern]);
  return {
    label: GROK_PROVIDER_LABEL,
    args: [...denyArgs, "acp"],
    authMethod: "cached_token",
    authMeta: { headless: true },
    requireAuthMethod: true,
    authMissingMessage: cursorLoginMessage("grok"),
    modes: { agent: "default", plan: "plan", readOnly: "ask" },
    endsOnRefusal: true,
    isRefusalStop: isGrokRefusalStop,
    continueOnUserDeny: true,
    extensions: grokExtensions,
    allowListNotice: cursorAllowListNotice,
    mcpConfigFiles: (cwd) => grokMcpConfigFiles(cwd, opts, extra.home ?? homedir()),
    ...(opts.ownToolsOnly ? { env: { ...GROK_COMPAT_DISABLE_ENV } } : {}),
  };
}
