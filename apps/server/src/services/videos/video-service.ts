import { randomUUID } from "node:crypto";
import type {
  BudgetHold,
  BudgetTarget,
  GenerateVideoRequest,
  Session,
  VideoConnectionsResponse,
  VideoJobStatus,
  VideoJobsResponse,
  VideoRouting,
} from "@agent-rishi/contracts";
import {
  MAX_VIDEO_BYTES,
  type MediaEngineRegistry,
  VideoCredentialUnavailable,
  type VideoEngine,
} from "@agent-rishi/providers";
import type { TurnRef } from "../../mcp/transcript";
import { notFound, ServiceError } from "../errors";
import { type StoredVideoJob, VideoJobStore } from "./jobs";
import { VideoQueueDriver } from "./queue-driver";
import { dispatchVideo } from "./video-dispatch";

export { videoBudgetConnection } from "./video-dispatch";

const RECHECK_MS = 30_000;
const POLL_MS = 5_000;
const terminal = (job: StoredVideoJob) =>
  job.state === "completed" || job.state === "failed" || job.state === "cancelled";

export interface VideoServiceDeps {
  file: string;
  registry: MediaEngineRegistry<VideoEngine>;
  routing: (projectId: string | null) => VideoRouting;
  session: (id: string) => Session | undefined;
  projectAvailable: (projectId: string | null) => boolean;
  refusal: (engine: VideoEngine) => string | null;
  gate: (target: BudgetTarget) => BudgetHold[];
  stage: (job: StoredVideoJob, bytes: Buffer) => void;
  staged: (job: StoredVideoJob) => boolean;
  deliver: (job: StoredVideoJob) => Promise<void>;
  completed?: (job: StoredVideoJob) => void;
  notify: (job: StoredVideoJob, reason: string) => void;
  heldChanged?: () => void;
  log?: (message: string) => void;
  now?: () => number;
}

/** The queue is owned by the server. The MCP request ends as soon as its intent is on disk. */
export class VideoService {
  private readonly jobs: VideoJobStore;
  private readonly driver: VideoQueueDriver;
  private readonly now: () => number;

  constructor(private readonly deps: VideoServiceDeps) {
    this.jobs = new VideoJobStore(deps.file);
    this.now = deps.now ?? Date.now;
    this.driver = new VideoQueueDriver({
      jobs: () => this.jobs.all(),
      now: this.now,
      advance: async (id, signal) => {
        const job = this.jobs.find(id);
        if (job && !terminal(job)) await this.advance(job, signal);
      },
      retry: (id) => {
        deps.log?.(`video: could not advance job ${id}`);
        const job = this.jobs.find(id);
        if (job && !terminal(job)) this.retry(job, "Video work will be retried.");
      },
    });
  }

  start(): void {
    this.driver.start();
  }

  stop(): Promise<void> {
    return this.driver.stop();
  }

  tick(): Promise<void> {
    return this.driver.tick();
  }

  /** A situation that can unblock unrouted work changed. Keep accepted jobs on their own clock. */
  wake(heldOnly = false): void {
    const now = this.now();
    for (const job of this.jobs.all()) {
      if (
        (job.state === "held" || (!heldOnly && job.state === "queued")) &&
        !this.driver.active(job.jobId) &&
        job.nextAt !== null &&
        job.nextAt > now
      ) {
        this.jobs.put({ ...job, nextAt: now });
      }
    }
    this.driver.schedule();
  }

  available(projectId: string | null): boolean {
    return this.deps.routing(projectId).mode !== "off";
  }

  hasJobs(sessionId: string): boolean {
    return [...this.jobs.all()].some((job) => job.sessionId === sessionId);
  }

  held(): Iterable<StoredVideoJob> {
    return [...this.jobs.all()].filter((job) => job.state === "held");
  }

  async connections(): Promise<VideoConnectionsResponse> {
    return Promise.all(
      this.deps.registry.list().map(async (engine) => {
        const status = await this.detect(engine);
        const refusal = this.deps.refusal(engine);
        return {
          id: engine.id,
          label: engine.label,
          model: engine.defaultModel,
          configured: status.available,
          reason: refusal ?? (status.available ? undefined : status.reason),
        };
      }),
    );
  }

  submit(session: Session, input: GenerateVideoRequest, turn: TurnRef | null): VideoJobStatus {
    this.jobs.assertReadable();
    const existing = [...this.jobs.all()].find(
      (job) => job.sessionId === session.id && job.input.requestKey === input.requestKey,
    );
    if (existing) {
      if (JSON.stringify(existing.input) !== JSON.stringify(input)) {
        throw new ServiceError(
          409,
          "video_request_conflict",
          "This video request key has different input.",
        );
      }
      return this.public(existing);
    }
    if (!this.available(session.projectId)) {
      throw new ServiceError(
        409,
        "video_disabled",
        "Enable video generation for this project first.",
      );
    }
    const job = this.jobs.put({
      jobId: randomUUID(),
      sessionId: session.id,
      projectId: session.projectId,
      turn,
      input,
      state: "queued",
      nextAt: this.now(),
    });
    this.driver.schedule();
    return this.public(job);
  }

  list(): VideoJobsResponse {
    return [...this.jobs.all()]
      .slice(-30)
      .reverse()
      .map((job) => ({
        ...this.public(job),
        sessionId: job.sessionId,
        projectId: job.projectId,
      }));
  }

  cancelAsOwner(id: string): VideoJobStatus {
    const job = this.jobs.find(id);
    if (!job) throw notFound("Video job not found.", "video_job_not_found");
    return this.cancel(job.sessionId, id);
  }

  status(sessionId: string, id: string, wakeWhenDone = false): VideoJobStatus {
    const job = this.owned(sessionId, id);
    const role = this.deps.session(sessionId)?.role;
    if (wakeWhenDone && !job.wakeWhenDone && !terminal(job)) {
      if (role !== "pm" && role !== "orchestrator") {
        throw new ServiceError(
          400,
          "video_wake_unavailable",
          "Only a project manager or orchestrator can request a video wake.",
        );
      }
      return this.public(this.update(job, { wakeWhenDone: true }));
    }
    return this.public(job);
  }

  cancel(sessionId: string, id: string): VideoJobStatus {
    const job = this.owned(sessionId, id);
    if (job.state === "queued" || job.state === "held") {
      return this.public(this.update(job, { state: "cancelled", nextAt: null, heldBy: undefined }));
    }
    if (job.state === "running" && this.engine(job)?.cancel) {
      return this.public(this.update(job, { cancelRequested: true, nextAt: this.now() }));
    }
    return this.public(job);
  }

  private async advance(job: StoredVideoJob, signal: AbortSignal): Promise<void> {
    switch (job.state) {
      case "queued":
      case "held":
        await dispatchVideo(job, signal, {
          registry: this.deps.registry,
          routing: this.deps.routing,
          session: this.deps.session,
          projectAvailable: this.deps.projectAvailable,
          refusal: this.deps.refusal,
          detect: (engine) => this.detect(engine),
          gate: (session, connection) => this.gate(session, connection),
          find: (id) => this.jobs.find(id),
          update: (active, patch) => this.update(active, patch),
          wait: (active, reason, heldBy) => this.wait(active, reason, heldBy),
          uncertain: (active, engine) => this.uncertain(active, engine),
          now: this.now,
        });
        return;
      case "submitting":
      case "awaiting_confirmation":
        await this.reconcile(job, signal);
        return;
      case "running":
        await this.poll(job, signal);
        return;
      case "delivering": {
        await this.deps.deliver(job);
        const current = this.jobs.find(job.jobId) ?? job;
        this.deps.completed?.(current);
        this.update(current, { state: "completed", nextAt: null, reason: undefined });
      }
    }
  }

  private async reconcile(job: StoredVideoJob, signal: AbortSignal): Promise<void> {
    const engine = this.engine(job);
    if (engine?.reconcile && job.credentialId) {
      const outcome = await engine.reconcile({
        ...job.input,
        credentialId: job.credentialId,
        signal,
      });
      if (outcome?.state === "accepted") {
        this.update(job, { state: "running", reference: outcome.reference, nextAt: this.now() });
        return;
      }
      if (outcome?.state === "refused") {
        this.wait(job, outcome.reason);
        return;
      }
    }
    this.uncertain(job, engine);
  }

  private uncertain(job: StoredVideoJob, engine?: VideoEngine): void {
    const reason =
      "The provider may have accepted this request. Check the original account before making another.";
    const next = this.update(job, {
      state: "awaiting_confirmation",
      reason,
      nextAt: engine?.reconcile ? this.now() + RECHECK_MS : null,
    });
    this.deps.notify(next, reason);
  }

  private async poll(job: StoredVideoJob, signal: AbortSignal): Promise<void> {
    const engine = this.engine(job);
    const { reference, credentialId } = job;
    if (!engine || !reference || !credentialId) {
      this.retry(job, "The original video connection is unavailable.");
      return;
    }
    try {
      if (this.deps.staged(job)) {
        this.delivering(job);
        return;
      }
      if (job.cancelRequested && engine.cancel) {
        await engine.cancel(reference, credentialId, signal);
        job = this.update(job, { cancelRequested: false });
      }
      const result = await engine.status(reference, credentialId, signal);
      if (result.state === "running") {
        this.update(job, { nextAt: this.now() + POLL_MS, reason: undefined, retryCount: 0 });
        return;
      }
      if (result.state !== "ready") {
        this.update(job, { state: result.state, reason: result.reason, nextAt: null });
        return;
      }
      if (
        result.bytes.length > MAX_VIDEO_BYTES ||
        result.bytes.length < 12 ||
        result.bytes.toString("ascii", 4, 8) !== "ftyp"
      ) {
        this.update(job, {
          state: "failed",
          reason: "The result is not a supported MP4.",
          nextAt: null,
        });
        return;
      }
      job = this.update(job, {
        outputTokens: result.outputTokens ?? engine.estimateOutputTokens?.(job.input),
        costUsd: result.costUsd,
      });
      this.deps.stage(job, result.bytes);
      this.delivering(job);
    } catch (error) {
      if (error instanceof VideoCredentialUnavailable) {
        this.deps.notify(job, error.message);
        this.retry(job, error.message);
      } else {
        this.retry(job, "The video result is temporarily unavailable.");
      }
    }
  }

  private delivering(job: StoredVideoJob): void {
    this.update(job, {
      state: "delivering",
      nextAt: this.now(),
      reason: undefined,
      artifactId: job.jobId,
      relativePath: `generated-videos/${job.jobId}.mp4`,
    });
  }

  private retry(job: StoredVideoJob, reason: string): void {
    const count = Math.min((job.retryCount ?? 0) + 1, 6);
    this.update(job, { reason, retryCount: count, nextAt: this.now() + POLL_MS * 2 ** count });
  }

  private gate(session: Session, connection: string): BudgetHold[] {
    return this.deps.gate({
      projectId: session.projectId,
      sessionId: session.id,
      role: session.role,
      team: session.team ?? undefined,
      connection,
    });
  }

  private wait(job: StoredVideoJob, reason: string, heldBy: BudgetHold[] = []): void {
    const unique = [...new Map(heldBy.map((hold) => [hold.budgetId, hold])).values()];
    this.update(job, {
      state: unique.length ? "held" : "queued",
      reason,
      heldBy: unique,
      nextAt: this.now() + RECHECK_MS,
      connection: undefined,
      model: undefined,
      credentialId: undefined,
      submittedAt: undefined,
    });
  }

  private update(job: StoredVideoJob, patch: Partial<StoredVideoJob>): StoredVideoJob {
    // A cancellation requested while a poll was pending survives that poll's next state write.
    const current = this.jobs.find(job.jobId);
    const value = this.jobs.put({
      ...job,
      cancelRequested: current?.cancelRequested,
      wakeWhenDone: current?.wakeWhenDone,
      ...patch,
    });
    if (job.state === "held" || value.state === "held") this.deps.heldChanged?.();
    this.driver.schedule();
    return value;
  }

  private async detect(engine: VideoEngine) {
    return engine
      .detect()
      .catch(() => ({ available: false as const, reason: "The credential could not be read." }));
  }

  private owned(sessionId: string, id: string): StoredVideoJob {
    const job = this.jobs.find(id);
    if (job?.sessionId !== sessionId) throw notFound("Video job not found.", "video_job_not_found");
    return job;
  }

  private engine(job: StoredVideoJob): VideoEngine | undefined {
    return job.connection ? this.deps.registry.get(job.connection) : undefined;
  }

  private public(job: StoredVideoJob): VideoJobStatus {
    return {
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
        (job.state === "running" && !job.cancelRequested && !!this.engine(job)?.cancel),
    };
  }
}
