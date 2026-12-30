import {
  BUILT_IN_PLANNING_TEAM,
  type PlanningRun,
  type StartPlanningRun,
} from "@agent-rishi/contracts";
import type { z } from "zod";
import { NO_REPORT, oneMore } from "./step-failures";

/** What a run is started with: the owner's request, and the project manager that passed it on. */
export type NewPlanningRun = z.infer<typeof StartPlanningRun> & Pick<PlanningRun, "askedBy">;

/** What a step's next session is told about the one before it, by why that one failed. */
const PROBLEMS: Record<string, string> = {
  invalid_planning_report: NO_REPORT,
  planning_session_needs_input:
    "It asked for input. Nobody answers in this step: decide yourself, note it in the report and finish.",
  planning_session_interrupted: "It was interrupted before it gave its report.",
};

/** The run after a step that failed: it waits, or research starts over once its reviews are used up. */
function failedStep(run: PlanningRun, reason: string): PlanningRun {
  if (
    run.stage === "review" &&
    run.reviewsDispatched >= (run.maxReviewCycles ?? BUILT_IN_PLANNING_TEAM.steps[1].roundsPerCycle)
  ) {
    return {
      ...run,
      stage: "research",
      active: null,
      status: "queued",
      reason: "review_cycle_complete",
    };
  }
  return { ...run, active: null, status: "queued", reason };
}

/**
 * `failedStep`, with the same step tried again by itself first: a report in the wrong shape or a
 * dropped session is no decision of the owner's, and a run that waited for one went unnoticed.
 * The next session is told what was wrong (`planningPrompt`). `otherModel`: the model was refused,
 * not its report, so the next one starts on another and none of its tries is used up.
 */
export function retriedStep(
  run: PlanningRun,
  reason: string,
  problem?: string,
  otherModel = false,
): PlanningRun {
  // A review nobody gave spends none of the plan's reviews; its tries are limited here.
  const given = run.stage === "review" && run.active?.counted ? 1 : 0;
  const unspent = { ...run, reviewsDispatched: Math.max(0, run.reviewsDispatched - given) };
  const failed = failedStep(unspent, reason);
  if (otherModel && failed.reason === reason) return { ...failed, status: "ready", reason: null };
  const known = problem ?? PROBLEMS[reason];
  const stepFailures =
    failed.reason === reason && known ? oneMore(run.stepFailures, known) : undefined;
  return stepFailures
    ? { ...failed, status: "ready", reason: null, stepFailures }
    : { ...failed, stepFailures };
}

/** JSON whose texts hold line breaks and tabs as they are, which it doesn't allow, with those escaped. */
const escapedLines = (json: string): string =>
  json.replace(/"(?:[^"\\]|\\[\s\S])*"/g, (text) =>
    // biome-ignore lint/suspicious/noControlCharactersInRegex: they are what is escaped
    text.replace(/[\u0000-\u001f]/g, (c) => JSON.stringify(c).slice(1, -1)),
  );

/**
 * The JSON object in a step's final answer: the whole of it, a fenced block, or the object with
 * the words a model put around it. Throws when there is none.
 */
export function reportJson(answer: string): unknown {
  const text = answer.trim();
  const fenced = [...text.matchAll(/```(?:json)?[^\S\n]*\n([\s\S]*?)\n\s*```/gi)].map((m) => m[1]);
  const bare = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  for (const candidate of [text, ...fenced.reverse(), bare]) {
    if (!candidate?.trim()) continue;
    for (const written of [candidate, escapedLines(candidate)]) {
      try {
        const value: unknown = JSON.parse(written);
        if (value && typeof value === "object" && !Array.isArray(value)) return value;
      } catch {
        // The next reading.
      }
    }
  }
  throw new Error("The final answer holds no JSON object");
}
