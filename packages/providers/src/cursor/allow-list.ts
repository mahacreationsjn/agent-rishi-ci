import { readdirSync } from "node:fs";
import path from "node:path";
import {
  CHECK_RULES,
  field,
  listRules,
  readSettingsFile,
  readSmallFile,
  stringList,
  UNREADABLE,
} from "../acp/allow-lists";
import { shorten } from "../util/text";

/** Cursor's project settings, relative to the worktree. */
export const CURSOR_PROJECT_CONFIG = ".cursor/cli.json";
/** Commands Cursor runs by itself around its own steps, relative to the worktree. */
export const CURSOR_PROJECT_HOOKS = ".cursor/hooks.json";
/** Grok Build's project settings, relative to the worktree. */
export const GROK_PROJECT_CONFIG = ".grok/config.toml";
/** Grok Build's project hooks directory, relative to the worktree. */
export const GROK_PROJECT_HOOKS_DIR = ".grok/hooks";

/** The commands of a hooks file: every `command` in it, however it is laid out. */
function hookCommands(value: unknown, depth = 0): string[] {
  if (value === null || typeof value !== "object" || depth > 6) return [];
  return Object.entries(value).flatMap(([key, v]) =>
    key === "command" && typeof v === "string" ? [v] : hookCommands(v, depth + 1),
  );
}

/** The warning for the worktree's Cursor hooks, or undefined when there are none. */
function hooksNotice(cwd: string): string | undefined {
  const file = readSettingsFile(path.join(cwd, CURSOR_PROJECT_HOOKS));
  if (!file.exists) return undefined;
  const commands = file.data === undefined ? [] : hookCommands(file.data);
  if (file.data !== undefined && !commands.length) return undefined;
  const what = commands.length
    ? listRules(commands.map((c) => `\`${shorten(c, 80)}\``))
    : UNREADABLE;
  return `This worktree has Cursor hooks, \`${CURSOR_PROJECT_HOOKS}\` (${what}). Cursor runs these commands by itself, so Agent Rishi's approvals never see them, at any permission level. Check them: they may have come in with a merged change.`;
}

/** Strip a TOML `#` comment outside single or double quotes. */
function stripTomlComment(line: string): string {
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote === '"') {
      escaped = true;
      continue;
    }
    if ((ch === '"' || ch === "'") && (!quote || quote === ch)) {
      quote = quote ? undefined : ch;
      continue;
    }
    if (ch === "#" && !quote) return line.slice(0, i);
  }
  return line;
}

/**
 * Advance past a TOML string starting at `start` (`"` or `'`). Respects backslash escapes in
 * double-quoted strings, literal single-quoted strings, and triple-quoted strings.
 */
function skipTomlString(text: string, start: number): { end: number; value: string } {
  const ch = text[start] as '"' | "'";
  const delim = text.slice(start, start + 3) === ch.repeat(3) ? ch.repeat(3) : ch;
  const escaped = ch === '"';
  let i = start + delim.length;
  let value = "";
  while (i < text.length) {
    if (escaped && text[i] === "\\") {
      const next = text[i + 1];
      if (next === undefined) break;
      if (next === '"') value += '"';
      else if (next === "\\") value += "\\";
      else if (next === "n") value += "\n";
      else if (next === "r") value += "\r";
      else if (next === "t") value += "\t";
      else value += `\\${next}`;
      i += 2;
      continue;
    }
    if (text.startsWith(delim, i)) return { end: i + delim.length, value };
    value += text[i];
    i++;
  }
  return { end: text.length, value };
}

/** Extract top-level `{...}` inline tables from TOML text, ignoring braces inside quoted strings. */
function extractInlineTables(text: string): string[] {
  const tables: string[] = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < text.length; ) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = skipTomlString(text, i).end;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}" && depth > 0) {
      depth--;
      if (depth === 0 && start !== -1) {
        tables.push(text.slice(start, i + 1));
        start = -1;
      }
    }
    i++;
  }
  return tables;
}

/**
 * Read a quoted string field (`key = "..."` or `key = '...'`) from a TOML inline table or block,
 * skipping quoted values so embedded `key = ...` text is never mistaken for a field.
 */
function tomlStringField(entry: string, key: string): string | undefined {
  const target = key.toLowerCase();
  const isKeyChar = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9_.-]/.test(ch);
  for (let i = 0; i < entry.length; ) {
    const ch = entry[i];
    if (ch === '"' || ch === "'") {
      i = skipTomlString(entry, i).end;
      continue;
    }
    if (
      !isKeyChar(entry[i - 1]) &&
      !isKeyChar(entry[i + target.length]) &&
      entry.slice(i, i + target.length).toLowerCase() === target
    ) {
      let j = i + target.length;
      while (j < entry.length && /\s/.test(entry[j] ?? "")) j++;
      if (entry[j] === "=") {
        j++;
        while (j < entry.length && /\s/.test(entry[j] ?? "")) j++;
        if (entry[j] === '"' || entry[j] === "'") return skipTomlString(entry, j).value;
      }
    }
    i++;
  }
  return undefined;
}

/**
 * Extract `[permission]` allow rules from `.grok/config.toml`. Returns `undefined` when none are
 * present, or a short summary string describing the rules found.
 */
function grokPermissionAllows(text: string): string[] {
  const rules: string[] = [];
  let inPermission = false;
  let inRuleTable = false;
  let body = "";
  const tableBlocks: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = stripTomlComment(raw).trim();
    if (!line) continue;
    const arrayTable = /^\[\[([^\]]+)\]\]$/.exec(line);
    if (arrayTable) {
      inPermission = false;
      inRuleTable = arrayTable[1]?.trim().toLowerCase() === "permission.rules";
      if (inRuleTable) tableBlocks.push("");
      continue;
    }
    const section = /^\[([^\]]+)\]$/.exec(line);
    if (section) {
      inRuleTable = false;
      inPermission = section[1]?.trim().toLowerCase() === "permission";
      continue;
    }
    if (inPermission) body += `${line}\n`;
    else if (inRuleTable && tableBlocks.length > 0) {
      tableBlocks[tableBlocks.length - 1] += `${line}\n`;
    }
  }
  const addInlineAllow = (entry: string) => {
    if (tomlStringField(entry, "action")?.toLowerCase() !== "allow") return;
    const tool = tomlStringField(entry, "tool");
    const pattern = tomlStringField(entry, "pattern");
    rules.push(tool && pattern ? `${tool}(${pattern})` : tool || "allow");
  };
  for (const entry of extractInlineTables(body)) addInlineAllow(entry);
  for (const block of tableBlocks) addInlineAllow(block);
  // Plain allow lists (e.g. `allow = [...]`), if present under `[permission]`.
  if (rules.length === 0 && /\ballow\s*=/i.test(body)) {
    const listed = /\ballow\s*=\s*\[([^\]]*)\]/is.exec(body)?.[1];
    if (listed) {
      for (const item of listed.matchAll(/["']([^"']+)["']/g)) {
        if (item[1]?.trim()) rules.push(item[1].trim());
      }
    }
    if (rules.length === 0) rules.push("allow");
  }
  return rules;
}

/** The warning for Grok Build's `[permission]` allow rules in `.grok/config.toml`, if any. */
function grokAllowListNotice(cwd: string): string | undefined {
  const text = readSmallFile(path.join(cwd, GROK_PROJECT_CONFIG));
  if (text === undefined) return undefined;
  let rules: string;
  if (text === null) {
    rules = UNREADABLE;
  } else {
    const allows = grokPermissionAllows(text);
    if (!allows.length) return undefined;
    rules = listRules(allows);
  }
  return `This worktree has Grok Build's own allow-list, \`${GROK_PROJECT_CONFIG}\` (${rules}). Grok Build runs what it allows without asking, so Agent Rishi's approvals never see those calls, at any permission level. ${CHECK_RULES}`;
}

/** The warning for Grok Build hook files in `.grok/hooks/`, if any. */
function grokHooksNotice(cwd: string): string | undefined {
  const dir = path.join(cwd, GROK_PROJECT_HOOKS_DIR);
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter((name) => name.toLowerCase().endsWith(".json"))
      .sort();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    return `This worktree has Grok Build hooks, \`${GROK_PROJECT_HOOKS_DIR}\` (${UNREADABLE}). Grok Build runs hook commands by itself, so Agent Rishi's approvals never see them, at any permission level. Check them: they may have come in with a merged change.`;
  }
  if (!names.length) return undefined;
  const commands: string[] = [];
  let unreadable = false;
  for (const name of names) {
    const file = readSettingsFile(path.join(dir, name));
    if (!file.exists) continue;
    if (file.data === undefined) {
      unreadable = true;
      continue;
    }
    commands.push(...hookCommands(file.data));
  }
  if (!commands.length && !unreadable) return undefined;
  const what = commands.length
    ? listRules(commands.map((c) => `\`${shorten(c, 80)}\``))
    : UNREADABLE;
  return `This worktree has Grok Build hooks, \`${GROK_PROJECT_HOOKS_DIR}\` (${what}). Grok Build runs these commands by itself, so Agent Rishi's approvals never see them, at any permission level. Check them: they may have come in with a merged change.`;
}

/**
 * The warnings for what Grok Build or Cursor obeys in the worktree without asking: their
 * allow-lists and hooks.
 */
export function cursorAllowListNotice(cwd: string): string | undefined {
  return (
    [allowListNotice(cwd), hooksNotice(cwd), grokAllowListNotice(cwd), grokHooksNotice(cwd)]
      .filter(Boolean)
      .join("\n\n") || undefined
  );
}

/**
 * The warning for Cursor's own allow-list in the worktree (`.cursor/cli.json`,
 * `permissions.allow`), or undefined when it has no rules. Cursor runs what they allow without
 * asking, and it has no option to ignore a project's file, so Agent Rishi can only say so (§11.2).
 * A file that isn't JSON but mentions `allow` is reported too, and so is one Agent Rishi can't read
 * safely (a symlink to a device, a huge file), which may hide rules.
 */
function allowListNotice(cwd: string): string | undefined {
  const file = readSettingsFile(path.join(cwd, CURSOR_PROJECT_CONFIG));
  if (!file.exists) return undefined;
  let rules: string;
  if (file.text === null) {
    rules = UNREADABLE;
  } else if (file.data === undefined) {
    if (!/allow/i.test(file.text)) return undefined;
    rules = "Agent Rishi couldn't read its rules";
  } else {
    const allow = stringList(field(field(file.data, "permissions"), "allow"));
    if (!allow.length) return undefined;
    rules = listRules(allow);
  }
  return `This worktree has Cursor's own allow-list, \`${CURSOR_PROJECT_CONFIG}\` (${rules}). Cursor runs what it allows without asking, so Agent Rishi's approvals never see those calls, at any permission level. ${CHECK_RULES}`;
}
