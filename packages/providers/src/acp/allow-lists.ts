import { parse as parseToml } from "@decimalturn/toml-patch";
import { parseJsonc } from "../util/jsonc";
import { MAX_FILE_BYTES, readSmallFile } from "../util/small-file";

export { MAX_FILE_BYTES, readSmallFile };

/**
 * Helpers for the warning an ACP session gives when its worktree holds the agent's own
 * allow-list (§11.2, `AcpAgentSpec.allowListNotice`). Cursor and Gemini CLI run what those rules
 * list without asking, so Agent Rishi never sees the call; a rule may have come in with a merged
 * change.
 */

/**
 * A settings file in the worktree: missing, or its text (null when it can't be read safely,
 * `readSmallFile`) and what it parses to (undefined when it isn't JSON).
 */
export type SettingsFile = { exists: false } | { exists: true; text: string | null; data: unknown };

/** Read a JSON settings file (comments and trailing commas allowed). Never throws. */
export function readSettingsFile(file: string): SettingsFile {
  const text = readSmallFile(file);
  if (text === undefined) return { exists: false };
  return { exists: true, text, data: text === null ? undefined : parseJsonc(text) };
}

/** What a warning says about a settings file it can't read safely (a device, too large, ...). */
export const UNREADABLE = "Agent Rishi couldn't read it safely";

/** `value[key]` when `value` is an object. */
export function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/** The non-empty strings of a list setting. */
export function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string" && v.trim() !== "")
    : [];
}

const MAX_SHOWN = 6;

/** Rules for a sentence: the first few, then how many more. */
export function listRules(rules: readonly string[]): string {
  const shown = rules.slice(0, MAX_SHOWN).join(", ");
  const more = rules.length - MAX_SHOWN;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

/** The closing advice of every allow-list warning. */
export const CHECK_RULES =
  "Check them before relying on Agent Rishi's permission levels: they may have come in with a merged change. Remove them to have every call asked again.";

const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * The names of a TOML config's `mcp_servers`. One Agent Rishi can't parse gives its whole text
 * as a name to look in, since the agent may read it more leniently.
 */
function tomlServerNames(text: string): string[] {
  try {
    const servers = field(parseToml(text), "mcp_servers");
    return servers && typeof servers === "object" ? Object.keys(servers) : [];
  } catch {
    return text.split(/[\s.=[\]{},]+/);
  }
}

/**
 * The first of `files` (MCP settings: JSON with `mcpServers` by name, or a `.toml` with
 * `mcp_servers`) with a server whose name starts like one of `names`, or undefined. The agent
 * reports its tools as that server's. A `.toml` that is there but can't be read safely counts as
 * one: the agent itself may still read it.
 */
export function fileNamingServer(
  files: readonly string[],
  names: readonly string[],
): string | undefined {
  const taken = (found: readonly string[]) =>
    found.some((name) => names.some((own) => plain(name).startsWith(plain(own))));
  return files.find((file) => {
    if (file.endsWith(".toml")) {
      const text = readSmallFile(file);
      return text === null || (text !== undefined && taken(tomlServerNames(text)));
    }
    const settings = readSettingsFile(file);
    if (!settings.exists || settings.text === null) return false;
    const servers = field(settings.data, "mcpServers");
    const found = servers && typeof servers === "object" ? Object.keys(servers) : [];
    return taken(found);
  });
}
