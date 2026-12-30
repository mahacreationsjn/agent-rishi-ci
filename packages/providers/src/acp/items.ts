import path from "node:path";
import type { FileChange, GeneratedImage, ItemStatus, ToolCallItem } from "@agent-rishi/contracts";
import { fromFileUrl } from "../policy/path-forms";
import { num, shorten, str, toJson, toolOutput } from "../util/text";
import type { AcpContentBlock, AcpToolCall, AcpToolContent } from "./protocol";

/**
 * What an agent's vendor fields say about a tool call, beyond ACP itself (`AcpExtensions.toolCall`):
 * the MCP server and tool it calls, the folder a command runs in, and its real kind.
 */
export interface AcpToolFacts {
  mcp?: { server: string; tool: string };
  cwd?: string;
  /** The folder the agent names can be read in more than one way: which one it is isn't known. */
  cwdUnclear?: boolean;
  /** The call's real kind, when the agent sends another one (`kind` of every later update too). */
  actualKind?: string;
  /** What the call does can't be told from what the agent sent: it is asked about, or refused. */
  unidentified?: boolean;
}

/** What is known about one tool call: the merged `tool_call` and `tool_call_update`s. */
export interface AcpToolState extends AcpToolCall, AcpToolFacts {
  /** The tool's name, when the agent reports one (later protocol drafts). */
  name?: string;
  startedAt?: number;
  endedAt?: number;
  /** Images the call created, reported by a vendor extension (e.g. Cursor's image generation). */
  generatedImages?: GeneratedImage[];
}

/** Add what the agent's vendor fields say (only the facts it names; earlier ones stay). */
export function addFacts(state: AcpToolState, facts: AcpToolFacts | undefined): void {
  if (facts?.mcp?.server && facts.mcp.tool) state.mcp = { ...facts.mcp };
  if (facts?.cwd) state.cwd = facts.cwd;
  if (facts?.cwdUnclear) state.cwdUnclear = true;
  if (facts?.unidentified) state.unidentified = true;
  if (facts?.actualKind) state.actualKind = facts.actualKind;
  if (state.actualKind) state.kind = state.actualKind;
}

/** Context for mapping: the worktree (relative paths resolve against it) and MCP server names. */
export interface AcpToolContext {
  cwd: string;
  mcpServers: readonly string[];
}

/** Merge a `tool_call_update` into what is known: given fields replace, `null` clears. */
export function mergeToolCall(state: AcpToolState, patch: AcpToolCall & { name?: unknown }) {
  for (const key of ["title", "kind", "status", "content", "locations"] as const) {
    if (patch[key] !== undefined) (state as unknown as Record<string, unknown>)[key] = patch[key];
  }
  if (patch.rawInput !== undefined) state.rawInput = patch.rawInput;
  if (patch.rawOutput !== undefined) state.rawOutput = patch.rawOutput;
  if (typeof patch.name === "string" && patch.name) state.name = patch.name;
}

/**
 * What is known of the call that `patch` is about. Once a call ended, one that says what it does is
 * another that reuses its id: nothing known of the ended one holds for it.
 */
export function sameCall(
  known: AcpToolState | undefined,
  patch: AcpToolCall,
): AcpToolState | undefined {
  const ended = known?.status === "completed" || known?.status === "failed";
  return ended && (patch.kind || patch.rawInput !== undefined) ? undefined : known;
}

/** The text of a content block (text blocks only). */
export function blockText(block: AcpContentBlock | undefined): string {
  return block?.type === "text" && typeof block.text === "string" ? block.text : "";
}

/** The text a tool call produced: its text content, else what its raw output carries. */
export function toolText(state: AcpToolState): string {
  const parts = (state.content ?? [])
    .map((c: AcpToolContent) =>
      c.type === "content" ? blockText(c.content as AcpContentBlock) : "",
    )
    .filter(Boolean);
  if (parts.length) return parts.join("\n");
  const raw = state.rawOutput;
  if (typeof raw === "string") return raw;
  const out = str(raw, "output") ?? str(raw, "stdout") ?? str(raw, "content") ?? str(raw, "text");
  const err = str(raw, "stderr");
  return [out, err].filter(Boolean).join("\n");
}

/** The command in an `execute` call's raw input; undefined when it has none. */
function rawCommand(input: unknown): string | undefined {
  const command = (input as Record<string, unknown> | undefined)?.command;
  if (Array.isArray(command)) return command.map(String).join(" ");
  if (typeof command === "string") return command;
  // `CommandLine`: Antigravity CLI's `run_command`.
  return str(input, "cmd") ?? str(input, "script") ?? str(input, "CommandLine");
}

/** The command an `execute` call runs: its raw input, else its title. */
export function commandOf(state: Pick<AcpToolCall, "rawInput" | "title">): string {
  return rawCommand(state.rawInput) ?? (state.title ?? "").replace(/^`(.*)`$/s, "$1");
}

const hasInput = (input: unknown): boolean =>
  input !== null && typeof input === "object" && Object.keys(input).length > 0;

/**
 * Whether an `execute` call says which command it runs. An agent that sends no raw input says it
 * in the title (Gemini CLI); with raw input that holds none, the title is only the model's words.
 */
export const saysCommand = (state: Pick<AcpToolCall, "rawInput" | "title">): boolean =>
  hasInput(state.rawInput) ? rawCommand(state.rawInput) !== undefined : !!state.title?.trim();

/** Whether a call's input names a file or a command, whatever kind the agent says it is. */
export const hasTarget = (state: AcpToolCall, cwd: string) =>
  rawCommand(state.rawInput) !== undefined || pathsOf(state, cwd).length > 0;

/**
 * The folder an `execute` call runs in: what the agent's vendor fields say, else its raw input's
 * `cwd`, else the worktree.
 */
export function workdirOf(state: Pick<AcpToolState, "rawInput" | "cwd">, cwd: string): string {
  const dir =
    state.cwd ??
    str(state.rawInput, "cwd") ??
    str(state.rawInput, "workdir") ??
    str(state.rawInput, "Cwd");
  return dir ? path.resolve(cwd, localPath(dir)) : cwd;
}

/** `/C:/dir/file`, a Windows path written as a URL's path (Antigravity CLI), as `C:/dir/file`. */
export function localPath(p: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" && /^[\\/][a-z]:[\\/]/i.test(p) ? p.slice(1) : p;
}

/** The raw-input fields agents name files and folders in, Antigravity CLI's in capitals. */
const PATH_FIELDS = [
  "path",
  "paths",
  "file_path",
  "filePath",
  "absolute_path",
  "absolutePath",
  "notebook_path",
  "file",
  "files",
  "uri",
  "directory",
  "dir_path",
  "target",
  "target_file",
  "target_directory",
  "destination",
  "source",
  "Path",
  "TargetFile",
  "AbsolutePath",
  "DirectoryPath",
  "SearchPath",
  "SearchDirectory",
  "File",
];

/** The file name filters of a `search` call. */
export function searchFilters(state: AcpToolCall): string[] {
  const input = state.rawInput as Record<string, unknown> | null | undefined;
  return ["glob", "include", "include_pattern", "includePattern", "file_pattern", "Includes"]
    .flatMap((key) => input?.[key])
    .filter((v): v is string => typeof v === "string" && v !== "");
}

/** Every path a tool call names: its locations, diffs and the usual raw-input fields. */
export function pathsOf(state: AcpToolCall, cwd: string): string[] {
  const found: string[] = [];
  for (const loc of state.locations ?? []) if (loc?.path) found.push(loc.path);
  for (const c of state.content ?? []) {
    if (c.type === "diff" && typeof c.path === "string") found.push(c.path);
  }
  for (const key of PATH_FIELDS) {
    const value = (state.rawInput as Record<string, unknown> | null | undefined)?.[key];
    for (const one of Array.isArray(value) ? value : [value]) {
      if (typeof one === "string" && one) found.push(one);
    }
  }
  return [
    ...new Set(
      found.map((p) => path.resolve(cwd, localPath(fromFileUrl(p, process.platform === "win32")))),
    ),
  ];
}

const lines = (text: string | null | undefined) =>
  text ? text.split("\n").filter((l, i, all) => l !== "" || i < all.length - 1).length : 0;

/** File changes of an edit call: its diffs, else the paths it names. */
function changesOf(state: AcpToolState, cwd: string): FileChange[] {
  const kind = state.kind;
  const diffs = (state.content ?? []).filter(
    (c): c is { type: "diff"; path: string; oldText?: string | null; newText: string } =>
      c.type === "diff" && typeof c.path === "string",
  );
  if (diffs.length) {
    return diffs.map((d) => {
      const added = d.oldText === null || d.oldText === undefined;
      return {
        path: path.resolve(cwd, localPath(d.path)),
        change: kind === "delete" ? "delete" : added ? "add" : "modify",
        ...(added ? { additions: lines(d.newText) } : {}),
      };
    });
  }
  const change: FileChange["change"] =
    kind === "delete" ? "delete" : kind === "move" ? "rename" : "modify";
  return pathsOf(state, cwd).map((p) => ({ path: p, change }));
}

/** `<server>__<tool>`, `<server>-<tool>`, `<server>: <tool>` and similar, for known servers. */
function mcpParts(
  name: string,
  servers: readonly string[],
): { server: string; tool: string } | undefined {
  const clean = name.replace(/^mcp(__|_|:|\/)/i, "");
  for (const server of [...servers].sort((a, b) => b.length - a.length)) {
    const m = new RegExp(`^${escapeRegExp(server)}(?:__|_|-|:\\s*|/|\\.)(.+)$`, "i").exec(clean);
    if (m?.[1]) return { server, tool: m[1].trim() };
  }
  return undefined;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * ACP's own tool kinds. A call of one of these kinds is that kind of call (a command, an edit,
 * a read, ...) whatever its name or title says, so it is never taken for an MCP tool.
 */
export const BUILTIN_KINDS: ReadonlySet<string> = new Set([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
]);

/**
 * The MCP server and tool a call belongs to: the identity the agent itself reports (its vendor
 * fields, `AcpToolFacts.mcp`), else one of `servers` named in its input, name or title. Only
 * calls of kind `other` (or no kind, or a custom `_kind`) can be MCP calls: the model writes the
 * name and the title, so a command titled `agent-rishi-x; rm -rf ~` stays a command.
 */
export function mcpOf(
  state: AcpToolState,
  servers: readonly string[],
): { server: string; tool: string } | undefined {
  if (typeof state.kind === "string" && BUILTIN_KINDS.has(state.kind)) return undefined;
  if (state.mcp) return state.mcp;
  const server = str(state.rawInput, "server") ?? str(state.rawInput, "serverName");
  const tool = str(state.rawInput, "tool") ?? str(state.rawInput, "toolName");
  if (server && tool && servers.includes(server)) return { server, tool };
  for (const label of [state.name, state.title]) {
    const parts = label ? mcpParts(label, servers) : undefined;
    if (parts) return parts;
  }
  return undefined;
}

/** The MCP server and tool of a call by what the agent reports (`mcpOf` without the model's text). */
export function reportedMcp(
  state: AcpToolState,
  servers: readonly string[],
): { server: string; tool: string } | undefined {
  if (typeof state.kind === "string" && BUILTIN_KINDS.has(state.kind)) return undefined;
  return state.mcp ?? (state.name ? mcpParts(state.name, servers) : undefined);
}

/**
 * Whether a call is one of `servers`' own, by what the agent reports. A tool's name must say so in
 * full: `mcp_<server>_<tool>`, not a server whose name only starts like it (`<server>-notes`).
 */
export function isServersTool(state: AcpToolState, servers: readonly string[]): boolean {
  if (typeof state.kind === "string" && BUILTIN_KINDS.has(state.kind)) return false;
  if (state.unidentified) return false;
  if (state.mcp) return servers.includes(state.mcp.server);
  const name = state.name ?? "";
  return servers.some((server) =>
    [`mcp__${server}__`, `mcp_${server}_`, `${server}__`].some(
      (start) => name.startsWith(start) && name.length > start.length,
    ),
  );
}

function itemStatus(status: AcpToolState["status"]): ItemStatus {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  return "in_progress";
}

/** An ACP tool call as an Agent Rishi `tool_call` item (§7.3), under the item id `id`. */
export function toolCallItem(
  state: AcpToolState,
  ctx: AcpToolContext,
  id: string = state.toolCallId,
): ToolCallItem {
  const output = toolText(state);
  const title = state.title?.trim() || undefined;
  const base = {
    id,
    kind: "tool_call" as const,
    status: itemStatus(state.status),
    toolName: state.name || (typeof state.kind === "string" ? state.kind : "") || "tool",
    ...(state.rawInput !== undefined ? { input: toJson(state.rawInput) } : {}),
    ...(output ? { output: toolOutput(output) } : {}),
    ...(state.status === "failed" ? { error: { message: shorten(output || "Failed", 500) } } : {}),
    ...(state.startedAt !== undefined && state.endedAt !== undefined
      ? { durationMs: Math.max(0, Math.round(state.endedAt - state.startedAt)) }
      : {}),
    ...(state.generatedImages?.length ? { generatedImages: state.generatedImages } : {}),
  };
  switch (state.kind) {
    case "execute": {
      const command = commandOf(state);
      const exit = num(state.rawOutput, "exitCode") ?? num(state.rawOutput, "exit_code");
      return {
        ...base,
        toolKind: "command",
        command,
        cwd: workdirOf(state, ctx.cwd),
        ...(exit !== undefined ? { exitCode: Math.round(exit) } : {}),
        title: title ?? `Run ${shorten(command, 60)}`,
      };
    }
    case "edit":
    case "delete":
    case "move": {
      const changes = changesOf(state, ctx.cwd);
      const only = changes.length === 1 ? changes[0] : undefined;
      const fallback = only
        ? `${only.change === "add" ? "Create" : only.change === "delete" ? "Delete" : "Edit"} ${path.basename(only.path)}`
        : `Edit ${changes.length || ""} files`.replace("  ", " ");
      return { ...base, toolKind: "file_edit", changes, title: title ?? fallback };
    }
    case "read": {
      const target = pathsOf(state, ctx.cwd)[0] ?? "";
      const line = state.locations?.[0]?.line;
      return {
        ...base,
        toolKind: "file_read",
        path: target,
        ...(typeof line === "number" && line >= 1 ? { startLine: Math.round(line) } : {}),
        title: title ?? `Read ${path.basename(target) || "file"}`,
      };
    }
    case "search": {
      const query =
        str(state.rawInput, "pattern") ??
        str(state.rawInput, "query") ??
        str(state.rawInput, "glob") ??
        title ??
        "";
      const where = str(state.rawInput, "path");
      return {
        ...base,
        toolKind: "search",
        query,
        ...(where ? { path: path.resolve(ctx.cwd, localPath(where)) } : {}),
        title: title ?? `Search ${shorten(query, 60)}`,
      };
    }
    case "fetch": {
      const url = str(state.rawInput, "url");
      const query = str(state.rawInput, "query");
      return {
        ...base,
        toolKind: "web",
        ...(url ? { url } : {}),
        ...(query ? { query } : {}),
        title: title ?? (url ? `Fetch ${shorten(url, 60)}` : "Web search"),
      };
    }
    default: {
      const mcp = mcpOf(state, ctx.mcpServers);
      if (mcp) return { ...base, toolKind: "mcp", ...mcp, title: `${mcp.server}: ${mcp.tool}` };
      return { ...base, toolKind: "other", title: title ?? base.toolName };
    }
  }
}
