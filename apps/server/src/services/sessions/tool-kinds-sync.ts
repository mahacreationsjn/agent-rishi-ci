import {
  type Settings,
  type ToolKindRule,
  toolKindRules,
  toolKindsDigest,
} from "@agent-rishi/contracts";
import { errorMessage, ServiceError } from "../errors";
import { type RunnerPort, runnerErrorCode } from "../runner-port";

/** How long a runner gets to take new rules. */
const PUSH_TIMEOUT_MS = 10_000;
/** How many times work refused for older rules is sent again (each time after a push). */
const RETRIES = 3;

export interface ToolKindsSyncDeps {
  settings: () => Settings;
  /** Every runner there is a connection for. */
  runners: () => readonly RunnerPort[];
  log?: (message: string) => void;
}

/**
 * The owner's tool kinds (`docs/foundation.md` §7) on every runner. A runner keeps one set
 * (`runner.toolKinds`) that every session it runs follows, from its next tool call, and every
 * session it opens starts with. A change is sent to every runner at once, and to a runner again
 * when it (re)connects; and each start, turn and steered message carries the fingerprint of the
 * rules as the server has them, which a runner with other ones refuses (`tool_kinds_stale`)
 * before doing anything: it is sent them, and the work goes again. Pushes to a runner go one at
 * a time and each sends the rules as they are when it goes, so a late one never puts older rules
 * back. A runner too old to keep them gets no work while any are declared.
 */
/** How long work waits for a runner to connect before its tool kinds can be checked. */
const CONNECT_MS = 30_000;

export class ToolKindsSync {
  /** The pushes to each runner, in order. */
  private readonly queues = new WeakMap<RunnerPort, Promise<void>>();

  constructor(private readonly deps: ToolKindsSyncDeps) {}

  rules(): ToolKindRule[] {
    return toolKindRules(this.deps.settings().policy.toolKinds);
  }

  /**
   * Run a start, a turn or a steered message on `runner` with the current rules: `send` is
   * given their fingerprint to send along, and is sent again, with the rules current then,
   * when the runner had other ones.
   */
  async run<T>(runner: RunnerPort, send: (digest: string | undefined) => Promise<T>): Promise<T> {
    // Whether a runner keeps them is known only once it is connected: an older one could start
    // in the meantime and take the work without them.
    if (!runner.isConnected() && this.rules().length > 0) {
      if (!(await runner.waitForConnection(CONNECT_MS))) {
        throw new ServiceError(
          503,
          "runner_unavailable",
          "This session's runner isn't connected, so the tool kinds you declared can't be checked on it yet. Try again in a moment.",
        );
      }
    }
    if (runner.isConnected() && runner.toolKinds?.() !== true) {
      if (this.rules().length > 0) {
        throw new ServiceError(
          409,
          "tool_kinds_unsupported",
          "This session's runner is too old to keep the tool kinds you declared, so it gets no work until it is updated.",
        );
      }
      return send(undefined);
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await send(toolKindsDigest(this.rules()));
      } catch (error) {
        if (runnerErrorCode(error) !== "tool_kinds_stale" || attempt >= RETRIES) throw error;
      }
      await this.push(runner);
    }
  }

  /** The rules were changed: sent to every connected runner now, so running sessions follow. */
  async changed(): Promise<void> {
    await Promise.all(this.deps.runners().map((runner) => this.refresh(runner)));
  }

  /** A runner (re)connected: the sessions it runs follow the current rules from now on. */
  async refresh(runner: RunnerPort): Promise<void> {
    if (!runner.isConnected() || runner.toolKinds?.() !== true) return;
    try {
      await this.push(runner);
    } catch (error) {
      // Its next start or turn sends them first.
      this.deps.log?.(`tool kinds: ${errorMessage(error)}`);
    }
  }

  /** Send a runner the rules as they are when the push goes, after its earlier pushes. */
  private push(runner: RunnerPort): Promise<void> {
    const next = (this.queues.get(runner) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        await runner.request({ name: "runner.toolKinds", rules: this.rules() }, PUSH_TIMEOUT_MS);
      });
    this.queues.set(runner, next);
    return next;
  }
}
