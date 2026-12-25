import type { RunnerCommandOf } from "@agent-rishi/contracts";
import { CommandError } from "./errors";

type Configure = RunnerCommandOf<"session.configure">;

export const notRunning = (id: string) =>
  new CommandError("unknown_session", `Session ${id} is not running`);

export const stoppedWhileOpening = () =>
  new CommandError("session_stopped", "The session was stopped while it opened");

/** Whether a hosted session is on its way out (asked again after a wait, when it may be). */
export const isClosing = (hosted: { state: string }) => hosted.state === "closing";

/**
 * A session the runner is opening. That takes a while, and the owner may stop it or lower its
 * permissions meanwhile: both are kept here, and hold before the session takes its first turn.
 */
export class OpeningSession {
  stopped = false;
  /** Changes of its settings that came meanwhile, in order. */
  readonly configured: Array<{
    cmd: Configure;
    done: () => void;
    failed: (error: unknown) => void;
  }> = [];
  /** Resolves once the session is hosted, or didn't open. */
  readonly settled: Promise<void>;
  private finish: () => void = () => {};

  constructor() {
    this.settled = new Promise((resolve) => {
      this.finish = resolve;
    });
  }

  configure(cmd: Configure): Promise<void> {
    return new Promise((done, failed) => {
      this.configured.push({ cmd, done, failed });
    });
  }

  /** It is `hosted` now, or it didn't open: then it takes no settings either. */
  settle(hosted: boolean): void {
    if (!hosted) for (const c of this.configured) c.failed(notRunning(c.cmd.sessionId));
    this.finish();
  }

  assertNotStopped(): void {
    if (this.stopped) throw stoppedWhileOpening();
  }
}
