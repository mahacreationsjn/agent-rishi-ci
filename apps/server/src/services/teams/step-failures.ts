import type { StepFailures } from "@agent-rishi/contracts";
import { z } from "zod";

/** A step's session that gave no usable report is replaced this often before the run waits. */
const RETRIES = 2;
const MAX_PROBLEM_CHARS = 1_500;
/** A longer answer isn't given back: it is kept with the run, and reading it costs as much. */
const MAX_ANSWER_CHARS = 40_000;

/** What the next session is told when the answer held no report at all. */
export const NO_REPORT = "Its final answer was not one JSON object of the schema.";

/** The step's failures with one more, or undefined once its tries are used up. */
export function oneMore(
  before: StepFailures | undefined,
  problem: string,
  given?: unknown,
): StepFailures | undefined {
  const count = (before?.count ?? 0) + 1;
  if (count > RETRIES) return undefined;
  const cut = problem.length > MAX_PROBLEM_CHARS;
  const answer = given === undefined ? undefined : JSON.stringify(given);
  return {
    count,
    problem: cut ? `${problem.slice(0, MAX_PROBLEM_CHARS)}…` : problem,
    ...(answer && answer.length <= MAX_ANSWER_CHARS ? { answer } : {}),
  };
}

/** What a step's prompt says of the answer before it, if there was one. */
export const notAccepted = (failures?: Pick<StepFailures, "problem" | "answer">): string[] =>
  failures
    ? [
        `An earlier answer to this step was not accepted: ${failures.problem}`,
        ...(failures.answer
          ? [
              'Correct that answer ("earlierAnswer" below) instead of starting over. What it cites has to be opened in this session too, so open again each place you keep.',
            ]
          : []),
      ]
    : [];

/** What is wrong with a report's shape, with how long a text is that may not be. */
export function shapeProblem(error: z.ZodError, report: unknown): string {
  const lengths = error.issues.flatMap(({ code, path, ...issue }) => {
    const text = (report as Record<string, unknown> | null)?.[String(path[0])];
    if (code !== "too_big" || path.length !== 1 || typeof text !== "string") return [];
    const { maximum } = issue as { maximum?: unknown };
    return [`${String(path[0])} has ${text.length} characters, and may have ${maximum}`];
  });
  return [...lengths, z.prettifyError(error)].join("\n");
}
