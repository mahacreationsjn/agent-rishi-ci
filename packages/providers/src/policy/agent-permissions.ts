import type { RiskAssessment } from "./assessment";
import { commandWrite, type WriteChecks } from "./command-writes";
import { type PathContext, resolveAgainst } from "./paths";
import type { SimpleCommand } from "./shell";
import type { Feed } from "./stdin-scripts";
import { WILDCARD, wildcardPattern } from "./wildcard";

/**
 * Agents' own permission files (§11.2). Cursor, Grok Build and Gemini CLI run what their allow-lists permit
 * without asking, so Agent Rishi never sees those calls. An agent that writes one (`echo … >
 * .cursor/cli.json`) would turn Agent Rishi's approvals off for itself and, once the file is merged,
 * for every later session in the project. So writing one asks at every level, Full included,
 * whichever agent writes it and wherever it is: the worktree, a folder in it, or the user's own
 * configuration.
 */

type Owner = "Cursor" | "Grok Build" | "Gemini CLI" | "Claude Code" | "OpenCode";

/** A path that holds an agent's permissions: one of its files, or a folder that holds them. */
export interface PermissionPath {
  owner: Owner;
  /** A folder holding them (`.cursor`, `.gemini/policies`): a copy into it may add one. */
  folder: boolean;
}

/**
 * What `target` is to an agent's permissions, compared in any case:
 * - Cursor: `.cursor/cli.json` (a project's), `cli-config.json` in `.cursor` or a `cursor`
 *   config folder (the user's);
 * - Grok Build: the settings in `.grok` (a project's or the user's) that hold its rules, sandbox
 *   and trust, and everything in its `hooks` and `plugins` folders, which run commands;
 * - Gemini CLI: `settings.json` and `trustedFolders.json` in `.gemini` (a project's or the
 *   user's), the system `settings.json` and `system-defaults.json` in `gemini-cli`, and any
 *   policy file in `.gemini/policies` or `gemini-cli/policies`;
 * - Claude Code: `settings.json` and `settings.local.json` in `.claude`, whose hooks run commands
 *   and whose rules allow them;
 * - OpenCode: `opencode.json` (or `.jsonc`) anywhere, and everything in `.opencode` (its plugins
 *   are code the server runs);
 * - the `.cursor`, `.grok`, `.gemini` and `.opencode` folders themselves.
 */
export function agentPermissionPath(target: string, ctx: PathContext): PermissionPath | undefined {
  const parts = resolveAgainst(target, ctx)
    .replace(/\\/g, "/")
    .toLowerCase()
    .split("/")
    .filter(Boolean);
  if (WILDCARD.test(target) || target.includes("$")) {
    const found = patternPermissionPath(parts);
    if (found) return found;
  }
  const base = parts.at(-1) ?? "";
  const parent = parts.at(-2);
  const file = (owner: Owner) => ({ owner, folder: false });
  if (parent === ".cursor" && /^(cli|cli-config|hooks)\.json$/.test(base)) {
    return file("Cursor");
  }
  if (parent === "cursor" && base === "cli-config.json") return file("Cursor");
  const grok = parts.lastIndexOf(".grok");
  if (grok >= 0) {
    const inside = parts[grok + 1];
    if (inside === undefined) return { owner: "Grok Build", folder: true };
    if (inside === "hooks" || inside === "plugins") {
      return { owner: "Grok Build", folder: grok === parts.length - 2 };
    }
    if (grok === parts.length - 2 && GROK_SETTINGS.test(inside)) return file("Grok Build");
  }
  if (parent === ".claude" && /^settings(\.local)?\.json$/.test(base)) return file("Claude Code");
  if (/^opencode\.jsonc?$/.test(base)) return file("OpenCode");
  const plugins = parts.indexOf(".opencode");
  if (plugins >= 0) return { owner: "OpenCode", folder: plugins === parts.length - 1 };
  if (parent === ".gemini" && (base === "settings.json" || base === "trustedfolders.json")) {
    return file("Gemini CLI");
  }
  if (parent === "gemini-cli" && (base === "settings.json" || base === "system-defaults.json")) {
    return file("Gemini CLI");
  }
  const policies = parts.findIndex(
    (p, i) => p === "policies" && (parts[i - 1] === ".gemini" || parts[i - 1] === "gemini-cli"),
  );
  if (policies >= 0) return { owner: "Gemini CLI", folder: policies === parts.length - 1 };
  if (base === ".cursor") return { owner: "Cursor", folder: true };
  if (base === ".gemini") return { owner: "Gemini CLI", folder: true };
  return undefined;
}

/** Grok Build's files in `.grok` that decide what runs without it asking. */
const GROK_SETTINGS =
  /^(?:(?:config|managed_config|requirements|sandbox|trusted_folders)\.toml|hooks-paths)$/;

/** The files and folders `agentPermissionPath` knows, by their last parts. */
const KNOWN: [string, Owner, boolean][] = [
  [".cursor/cli.json", "Cursor", false],
  [".cursor/cli-config.json", "Cursor", false],
  [".cursor/hooks.json", "Cursor", false],
  ["cursor/cli-config.json", "Cursor", false],
  [".grok/config.toml", "Grok Build", false],
  [".grok/managed_config.toml", "Grok Build", false],
  [".grok/requirements.toml", "Grok Build", false],
  [".grok/sandbox.toml", "Grok Build", false],
  [".grok/trusted_folders.toml", "Grok Build", false],
  [".grok/hooks-paths", "Grok Build", false],
  [".grok/hooks/x.json", "Grok Build", false],
  [".grok/hooks", "Grok Build", true],
  [".grok/plugins", "Grok Build", true],
  [".gemini/settings.json", "Gemini CLI", false],
  [".gemini/trustedfolders.json", "Gemini CLI", false],
  ["gemini-cli/settings.json", "Gemini CLI", false],
  ["gemini-cli/system-defaults.json", "Gemini CLI", false],
  [".gemini/policies/x.toml", "Gemini CLI", false],
  ["gemini-cli/policies/x.toml", "Gemini CLI", false],
  [".claude/settings.json", "Claude Code", false],
  [".claude/settings.local.json", "Claude Code", false],
  ["opencode.json", "OpenCode", false],
  ["opencode.jsonc", "OpenCode", false],
  [".opencode/plugin/x.ts", "OpenCode", false],
  [".opencode", "OpenCode", true],
  [".gemini/policies", "Gemini CLI", true],
  [".cursor", "Cursor", true],
  [".grok", "Grok Build", true],
  [".gemini", "Gemini CLI", true],
];

/**
 * What a path with a wildcard or a variable (`.cur*r/cli.json`, `$D/cli.json`) could be: any of
 * the known ones its last parts could match, a variable matching anything. A path of wildcards
 * and variables only is left to the other rules.
 */
function patternPermissionPath(parts: string[]): PermissionPath | undefined {
  for (const [known, owner, folder] of KNOWN) {
    const depth = known.split("/").length;
    const tail = parts
      .slice(-depth)
      .join("/")
      .replace(/\$(\{[^}]*\}|\w+)?/g, "*");
    // Only wildcards (`$out`, `*`) name nothing in particular.
    if (!/[^*?[\]/]/.test(tail)) continue;
    // Nor does `*.json` name the one file that is known by its name alone.
    if (depth === 1 && /^[^*?[]{0,3}[*?[]/.test(tail)) continue;
    const pattern = wildcardPattern(tail, true);
    if (!pattern || pattern.test(known)) return { owner, folder };
  }
  return undefined;
}

/** A verdict on writing an agent's permissions, which every level asks about. */
export function agentPermissionsRisk(owner: Owner, target: string): RiskAssessment {
  return {
    risky: true,
    action: "file_change",
    reason: `Changes ${owner}'s own permissions (${target}): what they allow runs without Agent Rishi asking`,
    always: true,
  };
}

/** The verdict on writing `target` when it holds an agent's permissions, else undefined. */
export function agentPermissionsWrite(
  target: string,
  ctx: PathContext,
): RiskAssessment | undefined {
  const found = agentPermissionPath(target, ctx);
  return found ? agentPermissionsRisk(found.owner, target) : undefined;
}

/** A permission file named in code (`'.cursor/cli.json'`, `".gemini\\settings.json"`). */
const MENTION =
  /(?:\.|[\\/])(cursor)[\\/]+cli(?:-config)?\.json|\.(grok)[\\/]+(?:[a-z_]+\.toml|hooks|plugins)|\.(gemini)[\\/]+(?:settings\.json|trustedfolders\.json|policies)|\.(claude)[\\/]+settings(?:\.local)?\.json|\b(opencode)\.jsonc?\b|\.(opencode)[\\/]/i;
const OWNERS: Record<string, Owner> = {
  cursor: "Cursor",
  grok: "Grok Build",
  gemini: "Gemini CLI",
  claude: "Claude Code",
  opencode: "OpenCode",
};

/**
 * One simple command's write of an agent's permissions: a redirect onto one, inline code that
 * names one (`node -e`, `python -c`, a PowerShell `[IO.File]::WriteAllText(…)`), or an argument
 * that is one, for any command that may write its arguments (`tee`, `cp`, `mv`, `sed -i`,
 * `dd of=<file>`, `Set-Content`, `Copy-Item`, `git checkout -- <file>`, ...). Reads, searches,
 * listings and deletions don't count.
 */
export function agentPermissionsCommand(
  cmd: SimpleCommand,
  ctx: PathContext,
  _feeds?: boolean,
  feed?: Feed,
): RiskAssessment | undefined {
  const checks: WriteChecks = {
    ctx,
    write: agentPermissionsWrite,
    unknown: (what) => ({
      risky: true,
      action: "file_change",
      reason: `Writes files that Agent Rishi can't see from the command (${what}); one could be an agent's own permissions`,
      always: true,
    }),
    mention: (code) => {
      const named = MENTION.exec(code);
      const owner = OWNERS[named?.slice(1).find(Boolean)?.toLowerCase() ?? ""];
      return named && owner ? agentPermissionsRisk(owner, named[0]) : undefined;
    },
  };
  return commandWrite(cmd, checks, feed);
}
