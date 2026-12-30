import type { StepFailures } from "@agent-rishi/contracts";

/** A step's session that gave no usable report is replaced this often before the run waits. */
const RETRIES = 2;
const MAX_PROBLEM_CHARS = 1_500;

/** What the next session is told when the answer held no report at all. */
export const NO_REPORT = "Its final answer was not one JSON object of the schema.";

/** The step's failures with one more, or undefined once its tries are used up. */
export function oneMore(
  before: StepFailures | undefined,
  problem: string,
): StepFailures | undefined {
  const count = (before?.count ?? 0) + 1;
  if (count > RETRIES) return undefined;
  const cut = problem.length > MAX_PROBLEM_CHARS;
  return { count, problem: cut ? `${problem.slice(0, MAX_PROBLEM_CHARS)}…` : problem };
}

/** What a step's prompt says of the answer before it, if there was one. */
export const notAccepted = (problem?: string): string[] =>
  problem ? [`An earlier answer to this step was not accepted: ${problem}`] : [];
