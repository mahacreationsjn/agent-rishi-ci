import { existsSync, readFileSync } from "node:fs";
import { GenerateVideoRequest, VideoJobStatus } from "@agent-rishi/contracts";
import { z } from "zod";
import { writeJsonFile } from "../../json-file";
import { ServiceError } from "../errors";

const StoredVideoJob = VideoJobStatus.omit({ cancelAvailable: true }).extend({
  sessionId: z.string(),
  projectId: z.string().nullable(),
  turn: z.object({ threadId: z.string(), turnId: z.string() }).nullable(),
  input: GenerateVideoRequest,
  nextAt: z.number().nullable(),
  credentialId: z.string().optional(),
  reference: z.string().optional(),
  cancelRequested: z.boolean().optional(),
  wakeWhenDone: z.boolean().optional(),
  submittedAt: z.iso.datetime().optional(),
  outputTokens: z.int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
  retryCount: z.int().nonnegative().optional(),
});
export type StoredVideoJob = z.infer<typeof StoredVideoJob>;

/** A job as the owner and the agent see it. */
export const publicJob = (job: StoredVideoJob, engineCancels: boolean): VideoJobStatus => ({
  jobId: job.jobId,
  state: job.state,
  connection: job.connection,
  model: job.model,
  reason: job.reason,
  heldBy: job.heldBy,
  artifactId: job.artifactId,
  relativePath: job.relativePath,
  cancelAvailable:
    job.state === "queued" ||
    job.state === "held" ||
    (job.state === "running" && !job.cancelRequested && engineCancels),
});

const JobFile = z.strictObject({ version: z.literal(1), jobs: z.array(StoredVideoJob) });

/** How long a submitted job's result is tried for, in case a key or a workspace comes back. */
const GIVE_UP_MS = 7 * 24 * 60 * 60_000;

/** What a failed try changes: a later one, or the end once the job is a week old. */
export function afterFailure(
  job: StoredVideoJob,
  reason: string,
  now: number,
  pollMs: number,
): Partial<StoredVideoJob> {
  if (job.submittedAt && now - Date.parse(job.submittedAt) > GIVE_UP_MS) {
    return {
      state: "failed",
      nextAt: null,
      reason:
        job.state === "delivering"
          ? "The video is saved in Agent Rishi, but it couldn't be copied into its session's workspace."
          : "The result couldn't be fetched for a week. Check the original account before making another.",
    };
  }
  const retryCount = Math.min((job.retryCount ?? 0) + 1, 6);
  return { reason, retryCount, nextAt: now + pollMs * 2 ** retryCount };
}

export class VideoJobStore {
  private readonly jobs = new Map<string, StoredVideoJob>();
  private unreadable = false;

  constructor(private readonly file: string) {
    if (!existsSync(file)) return;
    try {
      const { jobs } = JobFile.parse(JSON.parse(readFileSync(file, "utf8")));
      for (const job of jobs) this.jobs.set(job.jobId, job);
    } catch {
      // Keep the only record of requests that might already have been charged.
      this.unreadable = true;
    }
  }

  all(): Iterable<StoredVideoJob> {
    return this.jobs.values();
  }

  find(id: string): StoredVideoJob | undefined {
    this.assertReadable();
    return this.jobs.get(id);
  }

  put(job: StoredVideoJob): StoredVideoJob {
    this.assertReadable();
    const next = new Map(this.jobs);
    next.set(job.jobId, job);
    writeJsonFile(this.file, { version: 1, jobs: [...next.values()] }, 0o600);
    this.jobs.set(job.jobId, job);
    return job;
  }

  assertReadable(): void {
    if (this.unreadable) {
      throw new ServiceError(
        503,
        "video_jobs_unreadable",
        "The video job store could not be read.",
      );
    }
  }
}
