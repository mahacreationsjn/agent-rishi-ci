import {
  agentRishiAccess,
  credentialsRisk,
  forReading,
  touchesAgentRishiCredentials,
  touchesAgentRishiHome,
} from "./agent-rishi-home";
import {
  listsAgentRishiHome,
  reachesHomeThroughFolder,
  reachesThroughFolder,
} from "./agent-rishi-search";
import type { RiskAssessment } from "./assessment";
import { binName, CD, isDiscard, unwrap } from "./command-words";
import { moveTo } from "./locations";
import type { PathContext } from "./paths";
import { onlyReads } from "./read-only";
import { secretArgument } from "./secrets";
import { type SimpleCommand, type WordPaths, wordPaths } from "./shell";

/** How a verdict names what was touched in Agent Rishi's home (`agentRishiAccess`). */
export const AGENT_RISHI_WHAT = {
  credentials: "Agent Rishi's own credentials",
  home: "Agent Rishi's own home",
} as const;

/** The paths each word of `cmd` may stand for: itself, and a PowerShell list's elements. */
export const pathsOf =
  (cmd: SimpleCommand): WordPaths =>
  (word, from) =>
    wordPaths(cmd, word, from);

/**
 * One simple command's access to Agent Rishi's home (§11.2, #320), its credentials first: a
 * redirect onto a path there, any argument (or here-string) that reaches one (read, written,
 * copied or deleted), a listing of a folder there, or a search or listing that reaches it from a
 * folder above (`./agent-rishi-search`). The session's own worktree under the home is not part of
 * it, nor, for a command that only reads (`onlyReads`) and whose output feeds no other command,
 * its own artifacts folder (`forReading`, #338): output handed on could name files there to a
 * command that writes or deletes them. Moving into the home with `cd` reads nothing; the command
 * that then reads is caught. `feeds`: the command's output is used by another command (a pipe or
 * a substitution).
 */
export function agentRishiCommand(
  cmd: SimpleCommand,
  given: PathContext,
  feeds: boolean,
): RiskAssessment | undefined {
  const { tokens, chdir } = unwrap(cmd.words);
  const bin = binName(tokens[0]);
  const args = tokens.slice(1);
  for (const target of cmd.writes) {
    const access = isDiscard(target, given.shell) ? undefined : agentRishiAccess(target, given);
    if (access) return credentialsRisk(`Writes ${AGENT_RISHI_WHAT[access]}: ${target}`);
  }
  for (const word of cmd.input ?? []) {
    const access = agentRishiAccess(word, given);
    if (access) return credentialsRisk(`Passes ${AGENT_RISHI_WHAT[access]}: ${word}`);
  }
  // A file PowerShell's variable syntax reads (`${C:\Users\me\.agent-rishi\agent-rishi.db}`).
  for (const item of cmd.reads ?? []) {
    const access = agentRishiAccess(item, feeds ? given : forReading(given));
    if (access) return credentialsRisk(`Reads ${AGENT_RISHI_WHAT[access]}: ${item}`);
  }
  if (runsAgentRishi(bin, args))
    return credentialsRisk(
      "Runs Agent Rishi's own program, which shows the install token and changes how it is reached",
    );
  if (CD.has(bin)) return undefined;
  // Where `env -C dir` or `sudo -D dir` runs it.
  const ctx = chdir.reduce((at, dir) => moveTo(dir, at), given);
  const paths = pathsOf(cmd);
  const reads = (a: string) => touchesAgentRishiCredentials(a, ctx);
  const touched = secretArgument(bin, args, [], reads, paths);
  if (touched) return credentialsRisk(`Accesses Agent Rishi's own credentials: ${touched}`);
  const through = reachesThroughFolder(bin, args, ctx, feeds, paths);
  if (through) return credentialsRisk(`Reaches Agent Rishi's own credentials from ${through}`);
  const home = !feeds && onlyReads(bin, args) ? forReading(ctx) : ctx;
  const inHome = (a: string) => touchesAgentRishiHome(a, home);
  const opened = secretArgument(bin, args, [], inHome, paths);
  if (opened) return credentialsRisk(`Accesses Agent Rishi's own home: ${opened}`);
  const listed = listsAgentRishiHome(bin, args, home);
  if (listed) return credentialsRisk(`Lists Agent Rishi's own home: ${listed}`);
  const below = reachesHomeThroughFolder(bin, args, home, feeds, paths);
  return below ? credentialsRisk(`Reaches Agent Rishi's own home from ${below}`) : undefined;
}

/** What starts a package's program by its name, with the word that says so. */
const RUNNERS: Record<string, string[] | undefined> = {
  npx: [],
  pnpx: [],
  bunx: [],
  npm: ["exec", "x"],
  pnpm: ["dlx", "exec"],
  yarn: ["dlx", "exec"],
  bun: ["x"],
};
const OWN_PROGRAM = /^agent-rishi(?:@.*)?$/i;
/** All it does with these is print about itself. */
const HARMLESS = new Set(["--version", "-v", "--help", "-h"]);

/** Whether this starts the `agent-rishi` command line, itself or through a package runner. */
function runsAgentRishi(bin: string, args: string[]): boolean {
  let rest = args;
  if (!OWN_PROGRAM.test(bin)) {
    const verbs = Object.hasOwn(RUNNERS, bin) ? RUNNERS[bin] : undefined;
    if (!verbs) return false;
    const words = args.filter((a) => !a.startsWith("-"));
    if (verbs.length > 0 && !verbs.includes(words.shift() ?? "")) return false;
    if (!OWN_PROGRAM.test(words[0] ?? "")) return false;
    rest = args.slice(args.indexOf(words[0] as string) + 1);
  }
  return !(rest.length === 1 && HARMLESS.has(rest[0] as string));
}
