import type { BudgetHold, Session } from "@agent-rishi/contracts";
import {
  type VideoAvailability,
  VideoCredentialUnavailable,
  type VideoEngine,
} from "@agent-rishi/providers";
import type { VideoServiceDeps } from "./deps";
import type { StoredVideoJob } from "./jobs";
import { videoBudgetConnection } from "./spend";

class DispatchDeferred extends Error {
  constructor(
    reason: string,
    readonly heldBy: BudgetHold[] = [],
  ) {
    super(reason);
  }
}

interface Ports
  extends Pick<
    VideoServiceDeps,
    "registry" | "routing" | "session" | "projectAvailable" | "refusal"
  > {
  now(): number;
  find(id: string): StoredVideoJob | undefined;
  detect(engine: VideoEngine): Promise<VideoAvailability>;
  gate(session: Session, connection: string): BudgetHold[];
  update(job: StoredVideoJob, patch: Partial<StoredVideoJob>): StoredVideoJob;
  wait(job: StoredVideoJob, reason: string, heldBy?: BudgetHold[]): void;
  uncertain(job: StoredVideoJob, engine: VideoEngine): void;
}

/** Nobody waits for its videos any more, so none is paid for. */
const hasEnded = (session: Session) =>
  session.role === "agent" && (session.status === "stopped" || Boolean(session.archivedAt));

/** Admit a queued job and commit its first outbound attempt before sending it. */
export async function dispatchVideo(
  job: StoredVideoJob,
  signal: AbortSignal,
  ports: Ports,
): Promise<void> {
  const session = ports.session(job.sessionId);
  if (!session) {
    ports.update(job, {
      state: "failed",
      nextAt: null,
      reason: "The requesting session is gone.",
    });
    return;
  }
  if (hasEnded(session)) {
    ports.update(job, {
      state: "cancelled",
      nextAt: null,
      heldBy: undefined,
      reason: "The requesting session was stopped or archived.",
    });
    return;
  }
  const routing = ports.routing(job.projectId);
  if (!ports.projectAvailable(job.projectId) || routing.mode === "off") {
    ports.wait(job, "Video generation is disabled or the project is unavailable.");
    return;
  }
  const broadHolds = ports.gate(session, "connection:video");
  if (broadHolds.length) {
    ports.wait(job, "Held by the Usage budget.", broadHolds);
    return;
  }
  const ids = routing.mode === "pinned" ? routing.connections.slice(0, 1) : routing.connections;
  const heldBy: BudgetHold[] = [];
  const reasons: string[] = [];
  for (const id of ids) {
    signal.throwIfAborted();
    const engine = ports.registry.get(id);
    if (!engine) {
      reasons.push(`Connection ${id} is unavailable.`);
      continue;
    }
    if (!engine.supports(job.input)) {
      reasons.push(`${engine.label} does not support the requested video options.`);
      continue;
    }
    const status = await ports.detect(engine);
    const current = ports.find(job.jobId);
    if (!current || ["completed", "failed", "cancelled"].includes(current.state)) return;
    signal.throwIfAborted();
    const freshRouting = ports.routing(job.projectId);
    if (
      !ports.projectAvailable(job.projectId) ||
      freshRouting.mode !== routing.mode ||
      freshRouting.connections.join(",") !== routing.connections.join(",")
    ) {
      ports.wait(job, "Video routing changed. The job will be checked again.");
      return;
    }
    const refusal = ports.refusal(engine);
    if (refusal || !status.available) {
      reasons.push(
        refusal ?? (status.available ? "" : (status.reason ?? `${engine.label} is unavailable.`)),
      );
      continue;
    }
    const holds = ports.gate(session, videoBudgetConnection(id));
    if (holds.length) {
      heldBy.push(...holds);
      continue;
    }
    const attempt = ports.update(job, {
      state: "submitting",
      connection: engine.id,
      model: engine.defaultModel,
      credentialId: status.credentialId,
      heldBy: undefined,
      reason: undefined,
      submittedAt: new Date(ports.now()).toISOString(),
      nextAt: ports.now(),
    });
    let result: Awaited<ReturnType<VideoEngine["generate"]>>;
    try {
      result = await engine.generate({
        ...job.input,
        credentialId: status.credentialId,
        signal,
        beforeSubmit: () => {
          const selected = ports.routing(job.projectId);
          if (
            signal.aborted ||
            !ports.projectAvailable(job.projectId) ||
            selected.mode !== routing.mode ||
            selected.connections.join(",") !== routing.connections.join(",")
          ) {
            throw new DispatchDeferred("Video routing changed. The job will be checked again.");
          }
          const now = ports.session(job.sessionId);
          if (!now || hasEnded(now)) throw new DispatchDeferred("The requesting session ended.");
          const reason = ports.refusal(engine);
          if (reason) throw new DispatchDeferred(reason);
          const lateHolds = ports.gate(session, videoBudgetConnection(id));
          if (lateHolds.length) throw new DispatchDeferred("Held by the Usage budget.", lateHolds);
        },
      });
    } catch (error) {
      if (error instanceof DispatchDeferred) {
        ports.wait(attempt, error.message, error.heldBy);
      } else if (error instanceof VideoCredentialUnavailable) {
        ports.wait(attempt, error.message);
      } else {
        ports.uncertain(attempt, engine);
      }
      return;
    }
    if (result.state === "accepted") {
      ports.update(attempt, { state: "running", reference: result.reference, nextAt: ports.now() });
      return;
    }
    if (!result.retryable) {
      ports.update(attempt, { state: "failed", reason: result.reason, nextAt: null });
      return;
    }
    // An explicit refusal means this attempt cannot be billed. Clear it before trying another.
    job = ports.update(attempt, { state: "queued", nextAt: ports.now(), reason: result.reason });
    reasons.push(result.reason);
  }
  ports.wait(
    job,
    reasons[0] ?? (heldBy.length ? "Held by the Usage budget." : "Connect a video provider."),
    heldBy,
  );
}
