import {
  type AutomationRun,
  type RunAutomationResponse,
  type Session,
  StartSessionRequest,
} from "@agent-rishi/contracts";
import { errorMessage, ServiceError } from "../errors";
import type { ExecutorDeps } from "./executor";

export function managedResponse(run: AutomationRun): RunAutomationResponse {
  if (run.status === "held") return { status: "held", run, sessionId: run.sessionId };
  if (run.status === "skipped") return { status: "skipped", run };
  if (run.status === "queued" && run.sessionId) {
    return { status: "queued", run, sessionId: run.sessionId, behind: [] };
  }
  return { status: "started", run, sessionId: run.sessionId };
}

type AdmissionDeps = Pick<
  ExecutorDeps,
  "runs" | "repo" | "sessions" | "orchestration" | "now" | "lastTurnStatus" | "log"
>;

/** Readmits a saved automation occurrence without charging its guards or creating another run. */
export class ManagedAutomationRuns {
  private readonly active = new Map<string, Promise<RunAutomationResponse>>();

  constructor(private readonly deps: AdmissionDeps) {}

  isAdmitting(id: string): boolean {
    return this.active.has(id);
  }

  admit(run: AutomationRun): Promise<RunAutomationResponse> {
    const active = this.active.get(run.id);
    if (active) return active;
    const next = Promise.resolve()
      .then(() => this.admitCurrent(run.id))
      .finally(() => {
        this.active.delete(run.id);
      });
    this.active.set(run.id, next);
    return next;
  }

  private async admitCurrent(id: string): Promise<RunAutomationResponse> {
    const run = this.deps.runs.get(id);
    if (
      !run.intent ||
      (run.status !== "queued" && run.status !== "held" && run.status !== "running")
    ) {
      return managedResponse(run);
    }
    try {
      return run.intent.kind === "start" ? await this.start(run) : await this.message(run);
    } catch (error) {
      if (error instanceof ServiceError && error.code === "budget_held") {
        return managedResponse(this.update(run, { status: "held" }));
      }
      if (error instanceof ServiceError && error.code === "project_archived")
        return managedResponse(run);
      this.deps.log?.(`automations: admission of ${id} failed: ${errorMessage(error)}`);
      return managedResponse(
        this.update(run, {
          status: "failed",
          intent: null,
          finishedAt: this.deps.now().toISOString(),
          error: { message: errorMessage(error) },
        }),
      );
    }
  }

  private async start(run: AutomationRun): Promise<RunAutomationResponse> {
    if (run.intent?.kind !== "start") return managedResponse(run);
    const request = StartSessionRequest.parse(run.intent.request);
    // A restart between the session or queued Join write and the run update keeps their owner.
    const joined = this.deps.sessions.automationMessage(run.id);
    if (joined || this.deps.sessions.automationMessageDelivered(run.id)) {
      if (!request.input || request.conflict?.resolution !== "join") {
        throw new Error("A joined automation lost its original target");
      }
      return this.message(
        this.update(run, {
          intent: {
            kind: "message",
            input: request.input,
            targetSessionId: request.conflict.sessionId,
          },
          sessionId: joined?.sessionId ?? request.conflict.sessionId,
        }),
      );
    }
    if (this.deps.sessions.automationMessageWithdrawn(run.id)) return this.messageWithdrawn(run);
    const existing = this.deps.repo.forAutomationRun(run.id);
    if (existing) return this.resumeStart(run, existing);
    const result = await this.deps.sessions.start(request, { automationRunId: run.id });
    if (result.status === "joined" && request.input) {
      return this.message(
        this.update(run, {
          intent: { kind: "message", input: request.input, targetSessionId: result.sessionId },
          sessionId: result.sessionId,
        }),
      );
    }
    if (result.status === "skipped" || result.status === "conflict") {
      const skipped = this.update(run, {
        status: "skipped",
        intent: null,
        skipReason: result.status === "conflict" ? "overlap" : "conflict_skip",
        finishedAt: this.deps.now().toISOString(),
      });
      return result.status === "conflict" && run.triggeredBy === "manual" && !request.conflict
        ? { status: "conflict", existing: result.existing }
        : managedResponse(skipped);
    }
    if (result.status === "queued" || result.status === "started") {
      return this.updateStart(run, this.deps.repo.get(result.sessionId));
    }
    throw new Error(`Unexpected automation start status: ${result.status}`);
  }

  private async resumeStart(run: AutomationRun, session: Session): Promise<RunAutomationResponse> {
    if (session.status === "queued") {
      await this.deps.sessions.releaseHeldStart(session, "automation");
      session = this.deps.repo.get(session.id);
    }
    return this.updateStart(run, session);
  }

  private updateStart(run: AutomationRun, session: Session): RunAutomationResponse {
    const pending = this.deps.repo.find(session.id)?.startMeta?.pending;
    if (session.status === "queued") {
      const saved = this.update(run, {
        sessionId: session.id,
        status: pending?.heldBy?.length ? "held" : "queued",
      });
      return saved.status === "held"
        ? managedResponse(saved)
        : {
            status: "queued",
            run: saved,
            sessionId: session.id,
            behind: this.deps.repo.find(session.id)?.startMeta?.queuedBehind ?? [],
          };
    }
    const last = this.deps.lastTurnStatus(session);
    const status =
      session.status === "failed" || last === "failed"
        ? "failed"
        : session.status === "stopped" || session.status === "interrupted" || last === "interrupted"
          ? "cancelled"
          : session.status === "idle" || session.status === "completed"
            ? "completed"
            : "running";
    return managedResponse(
      this.update(run, {
        sessionId: session.id,
        status,
        intent: null,
        progress: session.progress,
        finishedAt: status === "running" ? null : this.deps.now().toISOString(),
        ...(status === "failed"
          ? { error: { message: session.result?.summary ?? "The session failed" } }
          : {}),
      }),
    );
  }

  private async message(run: AutomationRun): Promise<RunAutomationResponse> {
    const intent = run.intent;
    if (!intent || intent.kind === "start" || !run.projectId) return managedResponse(run);
    if (this.deps.sessions.automationMessageDelivered(run.id)) return this.messageAccepted(run);
    let op = this.deps.sessions.automationMessage(run.id);
    if (!op) {
      if (this.deps.sessions.automationMessageWithdrawn(run.id)) return this.messageWithdrawn(run);
      const target = intent.kind === "message" && intent.targetSessionId;
      const session = target
        ? this.deps.repo.get(target)
        : await this.deps.orchestration().roles.ensure("pm", run.projectId);
      op = this.deps.sessions.queueAutomationMessage(session.id, intent.input, run.id);
    }
    run = this.update(run, {
      sessionId: op.sessionId,
      status: op.heldBy?.length ? "held" : "queued",
    });
    await this.deps.sessions.flushOutbox(
      op.sessionId,
      op.id,
      intent.kind === "triage"
        ? () => {
            const current = this.deps.runs.get(run.id);
            if (current.status === "queued" || current.status === "held") {
              this.update(current, { status: "running" });
            }
          }
        : undefined,
    );
    if (this.deps.sessions.automationMessageDelivered(run.id)) {
      return this.messageAccepted(this.deps.runs.get(run.id));
    }
    const current = this.deps.runs.get(run.id);
    if (!current.intent) return managedResponse(current);
    const waiting = this.deps.sessions.automationMessage(run.id);
    return managedResponse(
      this.update(current, {
        sessionId: waiting?.sessionId ?? current.sessionId,
        status: waiting?.heldBy?.length ? "held" : "queued",
      }),
    );
  }

  private messageWithdrawn(run: AutomationRun): RunAutomationResponse {
    return managedResponse(
      this.update(run, {
        status: "cancelled",
        intent: null,
        finishedAt: this.deps.now().toISOString(),
      }),
    );
  }

  private messageAccepted(run: AutomationRun): RunAutomationResponse {
    if (!run.intent) return managedResponse(run);
    if (run.intent.kind === "triage") {
      return managedResponse(
        this.update(run, {
          status: "running",
          intent: null,
          progress: {
            text: "Waiting for the PM's triage decision",
            at: this.deps.now().toISOString(),
          },
        }),
      );
    }
    return managedResponse(
      this.update(run, {
        status: "completed",
        intent: null,
        finishedAt: this.deps.now().toISOString(),
      }),
    );
  }

  private update(run: AutomationRun, change: Partial<AutomationRun>): AutomationRun {
    const next = { ...run, ...change };
    return Object.entries(change).every(
      ([key, value]) => JSON.stringify(value) === JSON.stringify(run[key as keyof AutomationRun]),
    )
      ? run
      : this.deps.runs.save(next);
  }
}
