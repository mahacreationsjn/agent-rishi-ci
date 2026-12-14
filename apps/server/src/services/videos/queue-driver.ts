import { safely } from "../errors";
import type { StoredVideoJob } from "./jobs";

const MAX_ACTIVE = 4;
const DISK_RETRY_MS = 30_000;

interface VideoQueueDriverDeps {
  jobs(): Iterable<StoredVideoJob>;
  now(): number;
  advance(id: string, signal: AbortSignal): Promise<void>;
  retry(id: string): void;
  log?: (message: string) => void;
}

/** Run independent due jobs with bounded concurrency and one timer for the next due job. */
export class VideoQueueDriver {
  private readonly tasks = new Map<string, { task: Promise<void>; abort: AbortController }>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private retryAt = 0;

  constructor(private readonly deps: VideoQueueDriverDeps) {}

  start(): void {
    this.running = true;
    this.schedule();
  }

  async stop(): Promise<void> {
    this.running = false;
    clearTimeout(this.timer);
    const tasks = [...this.tasks.values()];
    for (const { abort } of tasks) abort.abort();
    await Promise.all(tasks.map(({ task }) => task));
  }

  /** The queue, or nothing (with a later look arranged) while it can't be read. */
  private jobs(): StoredVideoJob[] {
    let jobs: StoredVideoJob[] = [];
    const read = safely("video: queue", this.deps.log, () => {
      jobs = [...this.deps.jobs()];
    });
    if (!read) this.retryAt = this.deps.now() + DISK_RETRY_MS;
    return jobs;
  }

  active(id: string): boolean {
    return this.tasks.has(id);
  }

  async tick(): Promise<void> {
    if (!this.running) return;
    if (this.deps.now() < this.retryAt) return this.schedule();
    const started: Promise<void>[] = [];
    for (const job of this.jobs()) {
      if (this.tasks.size >= MAX_ACTIVE) break;
      if (job.nextAt === null || job.nextAt > this.deps.now() || this.active(job.jobId)) continue;
      const abort = new AbortController();
      const task = Promise.resolve()
        .then(() => this.deps.advance(job.jobId, abort.signal))
        .catch(() => this.deps.retry(job.jobId))
        .catch(() => {
          this.retryAt = this.deps.now() + DISK_RETRY_MS;
        })
        .finally(() => {
          this.tasks.delete(job.jobId);
          this.schedule();
        });
      this.tasks.set(job.jobId, { task, abort });
      started.push(task);
    }
    this.schedule();
    await Promise.all(started);
  }

  schedule(): void {
    clearTimeout(this.timer);
    if (!this.running || this.tasks.size >= MAX_ACTIVE) return;
    const jobs = this.deps.now() < this.retryAt ? [] : this.jobs();
    // While the disk can't be read or written, the next look is at `retryAt`.
    let at = this.deps.now() < this.retryAt ? this.retryAt : Infinity;
    for (const job of jobs) {
      if (job.nextAt !== null && !this.active(job.jobId)) at = Math.min(at, job.nextAt);
    }
    if (at < Infinity) {
      const delay = Math.max(0, at - this.deps.now());
      this.timer = setTimeout(() => void this.tick(), delay).unref();
    }
  }
}
