import {
  DEFAULT_SANDBOX_DISK_GB,
  type InboxItem,
  type RunnerRecord,
  sandboxRefFor,
} from "@agent-rishi/contracts";
import type { Db } from "../db/client";
import { listRunnerRecords } from "../events/runner-projection";
import { errorMessage } from "../services/errors";
import { findExecutionTarget } from "../services/execution/target-rows";
import type { ExecutionBackend } from "./backend";

export interface DiskWatchDeps {
  db: Db;
  backend: ExecutionBackend;
  /** Put an item in the inbox. */
  raise: (item: InboxItem) => void;
  log?: (message: string) => void;
}

const EVERY_MS = 30_000;

/**
 * Docker's own volumes can't have a size on most hosts, so a container that writes without end
 * would fill the disk Docker uses. This measures the running ones and stops one that holds more
 * than the Docker target's `diskGb`; its files stay. Once the limit is above what it held, it is
 * started again (a server restart also starts it, and it is measured again then).
 */
export class SandboxDiskWatch {
  private timer: NodeJS.Timeout | undefined;
  private checking: Promise<void> | undefined;
  /** What the containers stopped here held, in MiB, by runner record. */
  private readonly stopped = new Map<string, number>();

  constructor(private readonly deps: DiskWatchDeps) {}

  start(): this {
    this.timer ??= setInterval(() => void this.check(), EVERY_MS).unref();
    return this;
  }

  stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    return this.checking ?? Promise.resolve();
  }

  /** Look at every container once; one look at a time. Never throws. */
  check(): Promise<void> {
    this.checking ??= this.checkAll().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }

  private async checkAll(): Promise<void> {
    const records = listRunnerRecords(this.deps.db).filter(
      (r) => r.backend === "docker" && r.state !== "deleted" && r.sandboxRef,
    );
    for (const record of records) {
      try {
        await this.checkOne(record);
      } catch (error) {
        this.deps.log?.(`sandboxes: disk of ${record.sandboxRef}: ${errorMessage(error)}`);
      }
    }
  }

  private async checkOne(record: RunnerRecord): Promise<void> {
    const { backend, db } = this.deps;
    const ref = sandboxRefFor(record.sandboxRef as string);
    const limitGb = findExecutionTarget(db, "docker")?.docker?.diskGb ?? DEFAULT_SANDBOX_DISK_GB;
    const held = this.stopped.get(record.id);
    const state = await backend.state(ref);
    if (state === "exited" && held !== undefined && held <= limitGb * 1024) {
      this.stopped.delete(record.id);
      await backend.start(ref);
      return;
    }
    if (state !== "running") return;
    const used = await backend.diskUsageMb(ref);
    if (used <= limitGb * 1024) return;
    await backend.stop(ref);
    this.stopped.set(record.id, used);
    this.deps.log?.(`sandboxes: stopped ${ref.container}: ${used} MB, limit ${limitGb} GB`);
    if (held === undefined) this.deps.raise(diskItem(record, limitGb));
  }
}

function diskItem(record: RunnerRecord, limitGb: number): InboxItem {
  const now = new Date().toISOString();
  return {
    id: `sandbox-disk-${record.id}`,
    kind: "message",
    status: "open",
    priority: "high",
    notify: "needs_you",
    title: "A container was stopped: its disk is over the limit",
    body: `The container of this session holds more than ${limitGb} GB, so Agent Rishi stopped it. Its files are kept. If the project needs the space, raise the disk limit in Settings › Execution targets › Docker, and the container starts again. Otherwise archive the session to delete them.`,
    projectId: record.projectId,
    sessionId: record.sessionId,
    threadId: null,
    itemId: null,
    requestId: null,
    issue: null,
    pr: null,
    automationRunId: null,
    createdAt: now,
    updatedAt: now,
    resolvedAt: null,
    resolution: null,
  };
}
