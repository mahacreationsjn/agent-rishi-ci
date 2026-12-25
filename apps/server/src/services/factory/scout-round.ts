import type { Project, ScoutRound } from "@agent-rishi/contracts";

/** Time the round has been running, not counting the time it was held waiting to file. */
export function roundRunMs(round: ScoutRound, now: Date): number {
  const held = round.heldSince ? now.getTime() - Date.parse(round.heldSince) : 0;
  return now.getTime() - Date.parse(round.startedAt) - round.heldMs - held;
}

/** The round waits to file, at the WIP limit or for an agent (from now, unless it already was). */
export function holdRound(round: ScoutRound, now: Date): ScoutRound {
  return round.heldSince ? round : { ...round, heldSince: now.toISOString() };
}

/** The hold is over: its time is added to the round's held time. */
export function releaseRound(round: ScoutRound, now: Date): ScoutRound {
  if (!round.heldSince) return round;
  const held = Math.max(0, now.getTime() - Date.parse(round.heldSince));
  return { ...round, heldSince: null, heldMs: round.heldMs + held };
}

export function defaultBranch(project: Project): string {
  return project.kind === "github"
    ? project.github.defaultBranch
    : (project.defaultBranch ?? "main");
}
