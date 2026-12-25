import type { RiskAssessment } from "./assessment";
import type { RiskContext } from "./targets";

/**
 * How much of one command line the risk classifier looks at (§11.2). A line can name the same
 * script many times over (functions that call each other, code whose strings are read as
 * commands), so each is judged once for each place it runs in, and a line that still takes more
 * than `MOST_STEPS` asks: the policy runs where every session waits for it.
 */
export interface Work {
  steps: number;
  /** Verdicts by script and place (`placeKey`). */
  seen: Map<string, RiskAssessment | undefined>;
}

/**
 * Steps for one line: a list of commands looked at, a third of a word, or 20 characters read. Ordinary lines take a
 * few hundred, and a long file written with a heredoc some thousands.
 */
const MOST_STEPS = 60_000;
/** Longest line judged, in characters. A file written with a heredoc fits many times over. */
export const LONGEST_LINE = 400_000;

export const newWork = (): Work => ({ steps: 0, seen: new Map() });

/** Too much to judge: every level asks. */
export const TOO_MUCH: RiskAssessment = {
  risky: true,
  action: "outside_worktree",
  reason: "Has more in it than can be judged",
  always: true,
};

/** Count the characters of a line or script being read. */
export function countRead(ctx: { work?: Work }, length: number): void {
  if (ctx.work) ctx.work.steps += length / 20;
}

/** Count one list of commands and its words; true when the line is over its limit. */
export function overworked(
  ctx: { work?: Work },
  list: readonly { words: string[] }[] = [],
): boolean {
  if (!ctx.work) return false;
  // Each word is tried as a path against everything guarded.
  ctx.work.steps += list.reduce((sum, cmd) => sum + 3 * cmd.words.length, 1);
  return ctx.work.steps > MOST_STEPS;
}

/**
 * `judge`'s verdict on a script, once for each `check`, text and place it runs in. A script that
 * sees functions or an input of the line around it is judged each time.
 */
export function judgeOnce(
  check: string,
  text: string,
  ctx: RiskContext,
  depth: number,
  judge: () => RiskAssessment | undefined,
): RiskAssessment | undefined {
  if (!ctx.work || ctx.functions?.size || ctx.stdin || ctx.pushed?.length) return judge();
  const key = [check, depth, ctx.shell, ctx.dir, ctx.psDrive, text].join("\0");
  const { seen } = ctx.work;
  if (!seen.has(key)) seen.set(key, judge());
  return seen.get(key);
}
