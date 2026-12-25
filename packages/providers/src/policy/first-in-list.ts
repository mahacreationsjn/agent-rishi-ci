import type { RiskAssessment } from "./assessment";
import { listOnlyReads, locationsThrough, ranLists, withFunctions } from "./blocks";
import { unwrap } from "./command-words";
import { MAX_LOCATIONS } from "./locations";
import { keptWords } from "./ps-assignments";
import { codeScripts, readings, scriptContext, scriptsOf } from "./ran-scripts";
import type { SimpleCommand } from "./shell";
import { type Feed, within } from "./stdin-scripts";
import type { RiskContext } from "./targets";
import { judgeOnce, overworked, TOO_MUCH } from "./work";

/**
 * The walk the risk classifier (`./risk`) makes over a whole command line before anything else
 * (§11.2), for what every level asks about: Agent Rishi's own home and credentials, an agent CLI's
 * login, an agent's allow-list. The first verdict a check gives anywhere wins, so an earlier
 * ordinary risk (`cat .env; …`) can't hide one of those.
 */

/**
 * One simple command's verdict for `firstInList`. `feeds`: its output is used by another
 * command (it sits in a substitution or a pipe). `feed`: the pipe it reads.
 */
export type CommandCheck = (
  cmd: SimpleCommand,
  ctx: RiskContext,
  feeds: boolean,
  feed: Feed,
) => RiskAssessment | undefined;

/** A command line that may leave the shell in more folders than are followed (`./locations`). */
export const TOO_MANY_LOCATIONS: RiskAssessment = {
  risky: true,
  action: "outside_worktree",
  reason: "Changes folders in more ways than can be followed",
  always: true,
};

/**
 * The first verdict `check` gives anywhere in `list`: substitutions, subshells, blocks, called
 * functions (`./blocks`) and inline scripts (`bash -c "…"`) included, following `cd` like
 * `classifyList`.
 */
export function firstInList(
  list: SimpleCommand[],
  given: RiskContext,
  depth: number,
  check: CommandCheck,
  feeds = false,
): RiskAssessment | undefined {
  if (overworked(given, list)) return TOO_MUCH;
  let heres = [withFunctions(list, given)];
  let head = 0;
  for (const [i, cmd] of list.entries()) {
    if (!cmd.piped) head = i;
    const piped = list[i + 1]?.piped === true;
    const feed = feedOf(list, i, head);
    for (const here of heres) {
      const inside = within(here, cmd, feed);
      for (const nested of cmd.nested) {
        const found = firstInList(nested, inside, depth, check, true);
        if (found) return found;
      }
      for (const ran of ranLists(cmd, inside)) {
        const found = firstInList(ran.list, ran.ctx, depth, check, feeds || piped);
        if (found) return found;
      }
      const scripts = [
        ...scriptsOf(cmd, here, depth, feed),
        ...codeScripts(cmd, here, depth, feed),
      ];
      for (const script of scripts) {
        const into = feeds || piped || script.feeds === true;
        const there = scriptContext(script, cmd, inside);
        const judge = () => {
          for (const inner of readings(script, there)) {
            const found = firstInList(inner, there, depth + 1, check, into);
            if (found) return found;
          }
          return undefined;
        };
        const plain = !script.commands && !script.scope?.size;
        const found = plain
          ? judgeOnce(`${check.name}:${script.dialect}:${into}`, script.text, there, depth, judge)
          : judge();
        if (found) return found;
      }
      for (const one of withKept(cmd)) {
        const found = check(one, here, feeds || piped, feed);
        if (found) return found;
      }
    }
    heres = locationsThrough(cmd, heres);
    if (!listOnlyReads([cmd])) heres = heres.map((here) => ({ ...here, changed: true }));
    // A location past the limit isn't checked, so it may be Agent Rishi's home: every level asks.
    if (heres.length > MAX_LOCATIONS) return TOO_MANY_LOCATIONS;
  }
  return undefined;
}

/** The pipe the command at `i` reads: the command at its `head`, and whether others sit between. */
export function feedOf(list: SimpleCommand[], i: number, head: number): Feed {
  return list[i]?.piped ? { source: list[head], filtered: i - 1 !== head } : {};
}

/**
 * `cmd`, then what else it may be: what a PowerShell assignment in it keeps in its variable
 * (`keptWords`), and the command it is when a variable in front is empty (`$x rm y`).
 */
export function withKept(cmd: SimpleCommand): SimpleCommand[] {
  const kept = keptWords(cmd);
  const bare = withoutVariables(cmd);
  return [cmd, ...(kept ? [kept] : []), ...(bare ? [bare] : [])];
}

/** An unset variable's text, and what is left of `${x:-rm` when its default is used. */
const VARIABLE = /\$\{\w+:?[-=+?]|\$\{[^}]*\}|\$\{\w+|\$(?:\w+|[@*#?$!-])|\$\([^()]*\)|`[^`]*`|\}/g;

/** The command `cmd` is when the variables its program's name is written with are empty. */
function withoutVariables(cmd: SimpleCommand): SimpleCommand | undefined {
  const { tokens } = unwrap(cmd.words);
  let at = 0;
  let name = "";
  // `${x:- }rm` is two words here, the second still in the braces.
  let open = false;
  for (; at < tokens.length && name === ""; at += 1) {
    const word = tokens[at] as string;
    if (!open && !cmd.vars?.has(word)) break;
    open = word.includes("${") ? !word.includes("}") : open && !word.includes("}");
    name = word.replace(VARIABLE, "").trim();
    // Quoted as a whole it stays a word, an empty one, which names no program.
    if (name === "" && cmd.quoted?.has(word)) return undefined;
  }
  if (at === 0) return undefined;
  const words = name === "" ? tokens.slice(at) : [name, ...tokens.slice(at)];
  return words.length > 0 ? { ...cmd, words, nested: [], blocks: undefined } : undefined;
}
