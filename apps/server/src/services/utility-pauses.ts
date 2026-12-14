/** Failures in a row before background jobs leave a choice alone. */
const PAUSE_AFTER = 2;
/** How long they leave it alone before one job tries it again. */
const PAUSE_MS = 10 * 60_000;

/**
 * The utility model choices that keep failing (a CLI that is signed out, or at its limit), so
 * the jobs nobody waits for stop starting them after every turn. In memory: a restart tries
 * everything again.
 */
export class UtilityPauses {
  private readonly failures = new Map<string, { count: number; until: number }>();

  constructor(private readonly now: () => number) {}

  paused(provider: string, model: string | undefined): boolean {
    return (this.failures.get(key(provider, model))?.until ?? 0) > this.now();
  }

  /** Records a failure; the minutes of the pause it starts, or null for none. */
  failed(provider: string, model: string | undefined): number | null {
    const id = key(provider, model);
    const count = (this.failures.get(id)?.count ?? 0) + 1;
    const pause = count >= PAUSE_AFTER;
    this.failures.set(id, { count, until: pause ? this.now() + PAUSE_MS : 0 });
    return pause ? PAUSE_MS / 60_000 : null;
  }

  worked(provider: string, model: string | undefined): void {
    this.failures.delete(key(provider, model));
  }
}

function key(provider: string, model: string | undefined): string {
  return `${provider}/${model ?? ""}`;
}
