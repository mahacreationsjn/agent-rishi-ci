import { BUILT_IN_PLANNING_TEAM, type PlanningRun } from "@agent-rishi/contracts";

/** The run after a step that failed: it waits, or research starts over once its reviews are used up. */
export function failedStep(run: PlanningRun, reason: string): PlanningRun {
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
