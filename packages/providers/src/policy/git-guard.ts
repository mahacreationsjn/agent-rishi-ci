import { type RiskAssessment, risky, SAFE } from "./assessment";
import { binName, unwrap } from "./command-words";
import type { SimpleCommand } from "./shell";

/**
 * The git setting Agent Rishi starts every agent with (`agentCliEnv`: a bare repository that the
 * agent only comes across isn't obeyed), and the commands that would take it away. An agent whose
 * work fails because of it says so; it doesn't get to decide that it goes without (§11.2).
 */
const VARIABLE = "GIT_CONFIG_PARAMETERS";
const KEPT = /safe\.barerepository=explicit/i;
const ASSIGNED = new RegExp(`^"?${VARIABLE}\\+?=`, "i");
const NAMED = new RegExp(`^(?:--unset=)?${VARIABLE}$`, "i");
const PS_VARIABLE = new RegExp(`\\$\\{?env:${VARIABLE}\\}?`, "i");
const PS_ITEM = new RegExp(`^(?:env:|environment::)[\\\\/]?${VARIABLE}$`, "i");
const DOTNET = new RegExp(`SetEnvironmentVariable\\(\\s*['"]?${VARIABLE}`, "i");

/** Shell words that set or drop the variables they are given. */
const SETS = new Set(["export", "set", "setx", "declare", "typeset", "local", "readonly", "env"]);
/** PowerShell commands that set or drop a variable given as `env:NAME`. */
const ITEMS =
  /^(?:(?:set|new|remove|clear|rename)-item|(?:set|clear|add)-content|si|ni|ri|rm|rmdir|rd|del|erase|cli|rni|sc|clc|ac)$/;

const DROPPED = risky(
  "outside_worktree",
  "Takes away a protection Agent Rishi starts agents with: git ignores bare repositories it comes across (safe.bareRepository)",
);

/** `setting` (`name=value`) turning the protection off for one git command. */
export function dropsGitSetting(setting: string): boolean {
  return /^safe\.barerepository(?:=|$)/i.test(setting) && !KEPT.test(setting);
}

/** `$env:GIT_CONFIG_PARAMETERS = ''` anywhere in a line: a command with nothing to run. */
const EMPTIED = new RegExp(`${PS_VARIABLE.source}\\s*=\\s*(?:''|"")`, "i");
export const emptiesGitGuard = (command: string): RiskAssessment =>
  EMPTIED.test(command) ? DROPPED : SAFE;

/** The verdict on a command that sets or drops the variable the protection is in. */
export function gitGuardRisk(cmd: SimpleCommand): RiskAssessment {
  const line = [cmd.assignedTo ?? "", ...cmd.words].join(" ");
  if (!/GIT_CONFIG_PARAMETERS/i.test(line) || KEPT.test(line)) return SAFE;
  const { tokens, assigns } = unwrap(cmd.words);
  if (PS_VARIABLE.test(cmd.assignedTo ?? "") || DOTNET.test(line)) return DROPPED;
  if (assigns.some((a) => ASSIGNED.test(a)) || ASSIGNED.test(cmd.words[0] ?? "")) return DROPPED;
  for (const words of [cmd.words, tokens]) {
    const bin = binName(words[0]);
    const args = words.slice(1);
    if (SETS.has(bin) && args.some((a) => ASSIGNED.test(a))) return DROPPED;
    if ((bin === "unset" || bin === "env") && args.some((a) => NAMED.test(a))) return DROPPED;
    if (ITEMS.test(bin) && args.some((a) => PS_ITEM.test(a))) return DROPPED;
  }
  return SAFE;
}
