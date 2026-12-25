import { archiveThread, archiveThreadOnce } from "./history";
import type { CodexRpc } from "./rpc";
import type { CodexSessionConfig } from "./session-config";

/**
 * Keeps a session's thread archived while no turn of it runs, so the Codex apps don't list it as
 * the user's own (`CodexSession`).
 */
export class ThreadParking {
  /** The thread being archived (or archived) on `rpc` after its turn; true once archived. */
  private parked: { rpc: CodexRpc; archived: Promise<boolean> } | undefined;
  /** The app-server that has the thread open, if any. */
  private openedOn: CodexRpc | undefined;

  constructor(
    private readonly config: CodexSessionConfig,
    private readonly env: Record<string, string> | undefined,
  ) {}

  opened(rpc: CodexRpc): void {
    this.openedOn = rpc;
  }

  /** A root turn ended: archive the thread. */
  park(rpc: CodexRpc, threadId: string): void {
    this.parked ??= { rpc, archived: archiveThread(rpc, threadId, this.config.archiveTimeoutMs) };
  }

  /** Archive the thread, then end its app-server with everything still loaded in it. */
  retire(rpc: CodexRpc, threadId: string): void {
    this.openedOn = undefined;
    const archived = archiveThread(rpc, threadId, this.config.archiveTimeoutMs);
    this.parked = { rpc, archived: archived.finally(() => rpc.close()) };
  }

  /** Resolves once an archive in flight is over. */
  async settled(): Promise<void> {
    await this.parked?.archived;
  }

  /**
   * Before a turn: wait for an archive still in flight. True when the thread must then be opened
   * again on `rpc` (unarchive + resume), also when the archive failed or ran out of time: one that
   * answers late still unloads the thread, and unarchiving a thread that isn't archived changes
   * nothing. A restarted app-server already reopened it when it started.
   */
  async unpark(rpc: CodexRpc): Promise<boolean> {
    const parked = this.parked;
    if (!parked) return false;
    this.parked = undefined;
    await parked.archived;
    return parked.rpc === rpc && !rpc.isClosed;
  }

  /** The session closes: out of the Codex apps' recents until Agent Rishi resumes it. */
  async close(rpc: CodexRpc | undefined, threadId: string | undefined): Promise<void> {
    if (this.parked) await this.parked.archived;
    else if (rpc && !rpc.isClosed && threadId) {
      await archiveThread(rpc, threadId, this.config.archiveTimeoutMs);
    }
  }

  /**
   * The app-server that had the thread open died (mid-turn, or holding a thread kept loaded for
   * its sub-agents): archive the thread through a short-lived one, so the crash doesn't leave it
   * listed. Not for an app-server that never opened it (a resume refused because another process
   * still writes to the thread). The next start waits for this archive (`settled`).
   */
  afterExit(exited: CodexRpc | undefined, threadId: string | undefined): void {
    if (!exited || exited !== this.openedOn || !threadId) return;
    this.openedOn = undefined;
    const before = this.parked;
    const archived = (async () =>
      (await before?.archived) ||
      archiveThreadOnce(this.config.executable, threadId, this.env ? { env: this.env } : {}))();
    this.parked = { rpc: exited, archived };
  }
}
