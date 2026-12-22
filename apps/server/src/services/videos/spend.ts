import type { BudgetTarget, ModelPrice, Session } from "@agent-rishi/contracts";
import type { VideoEngine } from "@agent-rishi/providers";
import { ServiceError } from "../errors";
import { findPrice } from "../usage/prices";
import type { PendingSpend } from "../usage/spend-reservation";
import type { VideoServiceDeps } from "./deps";
import type { StoredVideoJob } from "./jobs";

export const videoBudgetConnection = (id: string) => `connection:video-${id}`;

/** What a video counts as while its cost isn't known: about the dearest clip there is. */
export const UNKNOWN_VIDEO_USD = 5;

/** How many videos one session may have waiting or being made. */
export const MAX_OPEN_VIDEOS = 10;

/** Refuse one more video from a session whose unfinished ones are `open`. */
export function assertMayQueue(open: readonly StoredVideoJob[]): void {
  if (open.length < MAX_OPEN_VIDEOS) return;
  throw new ServiceError(
    429,
    "too_many_videos",
    `This session has ${open.length} unfinished videos, the most it may have. Wait for one to finish, or cancel one.`,
  );
}

/** A request that may never have been accepted stops counting after a day. */
const UNCERTAIN_MS = 24 * 60 * 60_000;

/** Whether the job may cost something that isn't in the usage ledger yet. */
function isUnrecorded(job: StoredVideoJob, now: number): boolean {
  switch (job.state) {
    case "submitting":
    case "running":
      return true;
    case "awaiting_confirmation":
      return now - Date.parse(job.submittedAt ?? "") < UNCERTAIN_MS;
    case "delivering":
      return !job.retryCount; // Its usage is recorded at the first try.
    default:
      return false;
  }
}

/** What the job is expected to cost. */
function videoEstimateUsd(
  job: StoredVideoJob,
  engine: VideoEngine | undefined,
  prices: readonly ModelPrice[],
): number {
  if (job.costUsd !== undefined) return job.costUsd;
  const tokens = job.outputTokens ?? engine?.estimateOutputTokens?.(job.input);
  const price =
    job.connection && job.model ? findPrice(job.connection, job.model, [...prices]) : null;
  if (tokens === undefined || !price) return UNKNOWN_VIDEO_USD;
  return (tokens * price.outputPerMTok) / 1_000_000;
}

/** What budgets judge a session's video on a connection by. */
export function videoTarget(session: Session, connection: string): BudgetTarget {
  return {
    projectId: session.projectId,
    sessionId: session.id,
    role: session.role,
    team: session.team ?? undefined,
    connection,
  };
}

/** What `jobs` are expected to cost beyond what the usage ledger holds. */
export function* pendingVideoSpend(
  jobs: Iterable<StoredVideoJob>,
  deps: Pick<VideoServiceDeps, "session" | "registry" | "prices">,
  now: number,
): Iterable<PendingSpend> {
  for (const job of jobs) {
    const session = deps.session(job.sessionId);
    if (!session || !job.connection || !isUnrecorded(job, now)) continue;
    yield {
      target: videoTarget(session, videoBudgetConnection(job.connection)),
      amountUsd: videoEstimateUsd(job, deps.registry.get(job.connection), deps.prices?.() ?? []),
    };
  }
}
