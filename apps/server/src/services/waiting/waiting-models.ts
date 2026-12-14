import type { RawEventEnvelope, Session } from "@agent-rishi/contracts";
import { errorMessage } from "../errors";

const CHECK_MS = 60_000;
const WAIT_EVENTS = new Set([
  "session.created",
  "session.updated",
  "planning_run.updated",
  "team_run.updated",
  "automation_run.created",
  "automation_run.updated",
]);

export interface WaitingModelsDeps {
  connected: () => boolean;
  /** The queued sessions that wait for a model, oldest first. */
  waiting: () => Session[];
  /** Starts one of them when its model can run now. */
  release: (session: Session) => Promise<unknown>;
  syncNotices: () => void;
  /** Looks again at work held by budgets: a step of its last sweep may have failed. */
  wakeHeld?: () => void;
  log?: (message: string) => void;
}

/**
 * Starts sessions that wait for a model and keeps the notices about them current. Most waits end
 * with an event (a connection is checked, a turn ends), but a usage limit resets and a CLI is
 * signed in without one, so it also looks every minute. Nobody waits for it: failures are logged.
 */
export class WaitingModels {
  private timer: ReturnType<typeof setInterval> | undefined;
  private syncing = false;

  constructor(private readonly deps: WaitingModelsDeps) {}

  start(): void {
    this.timer ??= setInterval(() => {
      if (!this.deps.connected()) return;
      this.deps.wakeHeld?.();
      this.wake();
    }, CHECK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  wake(): void {
    void this.releaseAll().then(() => this.sync());
  }

  private async releaseAll(): Promise<void> {
    try {
      for (const session of this.deps.waiting()) {
        await this.deps
          .release(session)
          .catch((error: unknown) => this.failed(`models: session ${session.id}`, error));
      }
    } catch (error) {
      this.failed("models", error);
    }
  }

  onEvents(events: readonly Pick<RawEventEnvelope, "type">[]): void {
    if (events.some((e) => WAIT_EVENTS.has(e.type))) queueMicrotask(() => this.sync());
  }

  /** A notice is an event itself, so one sync never starts another. */
  sync(): void {
    if (this.syncing) return;
    this.syncing = true;
    try {
      this.deps.syncNotices();
    } catch (error) {
      this.failed("notices", error);
    } finally {
      this.syncing = false;
    }
  }

  private failed(what: string, error: unknown): void {
    this.deps.log?.(`waiting ${what}: ${errorMessage(error)}`);
  }
}
