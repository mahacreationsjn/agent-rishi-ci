import { DEFAULT_MAX_CLI_UPDATE_MS } from "@agent-rishi/providers";
import { CommandError } from "./errors";

export { DEFAULT_MAX_CLI_UPDATE_MS };

export interface UpdateLockHandle {
  readonly gen: number;
  readonly deadlineAt: number;
  readonly remainingMs: () => number;
  readonly isCurrent: () => boolean;
  readonly release: () => void;
}

interface ActiveUpdate {
  gen: number;
  timer: NodeJS.Timeout;
}

/**
 * Per-provider busy/updating gate with a bounded deadline so a hanging update can never keep a
 * provider from starting work. Each lock holds a generation token; if the deadline expires, the
 * lock is forcibly released and any late `release()` / completion for that generation is ignored.
 */
export class CliUpdateGate {
  private readonly active = new Map<string, ActiveUpdate>();
  private readonly inFlight = new Map<string, number>();
  private nextGen = 1;

  constructor(
    private readonly opts: {
      maxUpdateMs?: number;
      onExpire?: (providerId: string, gen: number) => void;
    } = {},
  ) {}

  /** True while an update holds the lock for `providerId`. */
  isUpdating(providerId: string): boolean {
    return this.active.has(providerId);
  }

  /** Throw `provider_updating` if an update currently holds the lock for `providerId`. */
  assertNotUpdating(providerId: string): void {
    if (this.active.has(providerId)) {
      throw new CommandError(
        "provider_updating",
        `${providerId} is being updated right now; wait for it to finish and try again.`,
      );
    }
  }

  /**
   * Track in-flight work on `providerId` (opening session, utility job, model refresh, fork).
   * Throws `provider_updating` if an update currently holds the lock.
   */
  async track<T>(providerId: string, run: () => Promise<T>): Promise<T> {
    this.assertNotUpdating(providerId);
    this.inFlight.set(providerId, (this.inFlight.get(providerId) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const next = (this.inFlight.get(providerId) ?? 1) - 1;
      if (next <= 0) this.inFlight.delete(providerId);
      else this.inFlight.set(providerId, next);
    }
  }

  /**
   * Atomically acquire the update lock for `providerId` if nothing is using it (neither active
   * host work nor tracked in-flight work nor another update). Returns `null` when busy.
   */
  tryAcquire(providerId: string, isHostBusy: (id: string) => boolean): UpdateLockHandle | null {
    if (this.active.has(providerId)) return null;
    if ((this.inFlight.get(providerId) ?? 0) > 0) return null;
    if (isHostBusy(providerId)) return null;

    const gen = this.nextGen++;
    const maxUpdateMs = this.opts.maxUpdateMs ?? DEFAULT_MAX_CLI_UPDATE_MS;
    const deadlineAt = Date.now() + maxUpdateMs;
    const timer = setTimeout(() => {
      const current = this.active.get(providerId);
      if (current?.gen === gen) {
        this.active.delete(providerId);
        this.opts.onExpire?.(providerId, gen);
      }
    }, maxUpdateMs);
    timer.unref();
    this.active.set(providerId, { gen, timer });

    const remainingMs = () => Math.max(0, deadlineAt - Date.now());
    const isCurrent = () => this.active.get(providerId)?.gen === gen;
    const release = () => {
      const current = this.active.get(providerId);
      if (current?.gen !== gen) return;
      clearTimeout(current.timer);
      this.active.delete(providerId);
    };
    return { gen, deadlineAt, remainingMs, isCurrent, release };
  }

  /** Clear all deadline timers on runner shutdown. */
  dispose(): void {
    for (const entry of this.active.values()) clearTimeout(entry.timer);
    this.active.clear();
    this.inFlight.clear();
  }
}

const DEFAULT_GATE = new CliUpdateGate();

/** Use the runner's gate, or a shared fallback for unit tests constructing partial cores. */
export function gateOf(core: { cliUpdateGate?: CliUpdateGate }): CliUpdateGate {
  return core.cliUpdateGate ?? DEFAULT_GATE;
}
