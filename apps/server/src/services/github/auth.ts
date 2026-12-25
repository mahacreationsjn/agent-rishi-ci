import type { GithubTokenSource } from "@agent-rishi/contracts";
import type { Exec } from "../exec";
import type { SecretStore } from "../secrets";

/** A resolved token. Never logged, persisted or returned by an API. */
export interface GithubToken {
  value: string;
  source: GithubTokenSource;
}

/** How long a token is used before `gh` is asked again: it may have signed out or switched. */
const MAX_AGE_MS = 5 * 60_000;

export interface GithubAuthDeps {
  maxAgeMs?: number;
  exec: Exec;
  secrets: SecretStore;
  /** How long a missing token is remembered before `gh` is asked again (default 30 s). */
  missRetryMs?: number;
  now?: () => number;
}

/**
 * The GitHub token (§9, §14): `gh auth token` read at runtime, else a token the user stored in
 * the OS keychain (`github.token`). Cached in memory; `invalidate()` after a 401 makes the next
 * call ask again, and so does its age, so a re-login or sign-out with `gh` is picked up without a
 * restart.
 */
export class GithubAuth {
  private cached: GithubToken | null = null;
  private cachedAt = 0;
  /** Counts the times the token was forgotten: a lookup from before one says nothing now. */
  private round = 0;
  private missAt = 0;
  private pending: Promise<GithubToken | null> | null = null;
  private reason: string | null = null;

  constructor(private readonly deps: GithubAuthDeps) {}

  /** The current token, or null when GitHub is not connected. */
  async token(): Promise<GithubToken | null> {
    const now = this.now();
    if (this.cached && now - this.cachedAt < (this.deps.maxAgeMs ?? MAX_AGE_MS)) return this.cached;
    if (this.missAt && now - this.missAt < (this.deps.missRetryMs ?? 30_000)) return null;
    if (!this.pending) {
      const pending = this.resolve().finally(() => {
        if (this.pending === pending) this.pending = null;
      });
      this.pending = pending;
    }
    return this.pending;
  }

  /** Whether `value` is the token in use, as far as is known without looking it up. */
  isCurrent(value: string): boolean {
    return this.cached?.value === value;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Forget the cached token (after a 401); `rejected` is the token that failed. */
  invalidate(rejected?: GithubToken): void {
    if (!rejected || this.cached?.value === rejected.value) this.cached = null;
    this.missAt = 0;
    this.pending = null;
    this.round++;
  }

  /** Why the last lookup found no token, for the "not connected" state. */
  lastReason(): string | null {
    return this.reason;
  }

  private async resolve(): Promise<GithubToken | null> {
    const round = this.round;
    const fromGh = await this.fromGh();
    const token = fromGh ?? (await this.fromKeychain());
    // Forgotten meanwhile (the owner removed or replaced it): look again.
    if (round !== this.round) return this.token();
    this.cached = null;
    if (token) {
      this.cachedAt = this.now();
      this.cached = token;
      this.missAt = 0;
      this.reason = null;
    } else {
      this.missAt = this.now();
    }
    return token;
  }

  private async fromGh(): Promise<GithubToken | null> {
    try {
      const result = await this.deps.exec("gh", ["auth", "token", "--hostname", "github.com"], {
        timeoutMs: 10_000,
        maxOutput: 16 * 1024,
      });
      if (result.notFound) {
        this.reason = "The GitHub CLI (gh) is not installed. Install it and run `gh auth login`.";
        return null;
      }
      const value = result.stdout.trim();
      if (result.code === 0 && /^\S+$/.test(value)) return { value, source: "gh" };
      this.reason = "GitHub CLI is not logged in. Run `gh auth login`.";
      return null;
    } catch {
      this.reason = "Could not run the GitHub CLI.";
      return null;
    }
  }

  private async fromKeychain(): Promise<GithubToken | null> {
    try {
      const value = (await this.deps.secrets.get("github.token"))?.trim();
      return value ? { value, source: "keychain" } : null;
    } catch {
      return null;
    }
  }
}
