import path from "node:path";
import {
  CHECK_RULES,
  field,
  listRules,
  readSettingsFile,
  stringList,
  UNREADABLE,
} from "../acp/allow-lists";
import { shorten } from "../util/text";

/** Cursor's project settings, relative to the worktree. */
export const CURSOR_PROJECT_CONFIG = ".cursor/cli.json";
/** Commands Cursor runs by itself around its own steps, relative to the worktree. */
export const CURSOR_PROJECT_HOOKS = ".cursor/hooks.json";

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

/** The warnings for what Cursor obeys in the worktree without asking: its allow-list and hooks. */
export function cursorAllowListNotice(cwd: string): string | undefined {
  return [allowListNotice(cwd), hooksNotice(cwd)].filter(Boolean).join("\n\n") || undefined;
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
