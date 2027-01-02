import { existsSync } from "node:fs";
import {
  CHECK_OUTPUT_LIMIT,
  type RunnerCommandOf,
  type RunnerCommandResult,
} from "@agent-rishi/contracts";
import { CommandError } from "../errors";
import { cwdMissing } from "../git/exec";
import type { ProcessSupervisor } from "../process/supervisor";
import { discoverRelatedTests, runRelatedTests } from "./related-tests";

/**
 * A session's project checks (§9 Project checks), run one at a time per session at the
 * server's request: `check.run` runs a command in the session's folder and answers with how it
 * ended and the end of its output; `check.cancel` (and `session.stop`) kills it. A check ends
 * when its own process exits, taking what it left running in the background with it
 * (`RunShellOptions.endTree`, which its result doesn't wait for); its timeout and `check.cancel`
 * always end it and free the session's slot. The server decides what runs, from the checks it
 * froze on the session; nothing here reads `.agent-rishi/project.json`.
 */
export class CheckRunner {
  private readonly running = new Map<string, AbortController>();

  constructor(
    private readonly supervisor: ProcessSupervisor,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly home?: string,
  ) {}

  async run(cmd: RunnerCommandOf<"check.run">): Promise<RunnerCommandResult<"check.run">> {
    return this.withSlot(cmd.sessionId, cmd.cwd, async (signal) => {
      const started = Date.now();
      let output = "";
      let total = 0;
      const result = await this.supervisor.runShell(cmd.command, {
        cwd: cmd.cwd,
        timeoutMs: cmd.timeoutMs,
        // Like an agent's shell (§4.2): tools behave as in CI and never wait on a prompt.
        env: cmd.ciEnv === false ? {} : { CI: this.env.CI || "true" },
        label: `check: ${cmd.command}`,
        ...(cmd.sandbox
          ? { sandbox: { ...cmd.sandbox, cwd: cmd.cwd, agentRishiHome: this.home } }
          : {}),
        signal,
        // A server or watcher a check leaves behind goes with it, and can't hold up its end.
        endTree: true,
        onOutput: (chunk) => {
          total += chunk.length;
          output = (output + chunk).slice(1 - CHECK_OUTPUT_LIMIT);
        },
      });
      const killed = result.timedOut || result.cancelled === true;
      return {
        exitCode: killed ? null : result.exitCode,
        timedOut: result.timedOut && result.cancelled !== true,
        cancelled: result.cancelled === true,
        durationMs: Date.now() - started,
        // The mark tells the redaction that what follows may be the end of a secret.
        output: total > output.length ? `…${output}` : output,
        truncated: total > output.length,
      };
    });
  }

  /** Discover tests depending on changed files using the same per-session slot and cancel signal. */
  async discoverRelated(
    cmd: RunnerCommandOf<"tests.related.discover">,
  ): Promise<RunnerCommandResult<"tests.related.discover">> {
    return this.withSlot(cmd.sessionId, cmd.cwd, (signal) =>
      discoverRelatedTests(this.supervisor, cmd, { env: this.env, home: this.home, signal }),
    );
  }

  /** Run discovered related tests using the same per-session slot and cancel signal. */
  async runRelated(
    cmd: RunnerCommandOf<"tests.related.run">,
  ): Promise<RunnerCommandResult<"tests.related.run">> {
    return this.withSlot(cmd.sessionId, cmd.cwd, (signal) =>
      runRelatedTests(this.supervisor, cmd, { env: this.env, home: this.home, signal }),
    );
  }

  private async withSlot<T>(
    sessionId: string,
    cwd: string,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (!existsSync(cwd)) throw cwdMissing(cwd);
    if (this.running.has(sessionId)) {
      throw new CommandError("check_running", "A check is already running for this session");
    }
    const abort = new AbortController();
    this.running.set(sessionId, abort);
    try {
      return await fn(abort.signal);
    } finally {
      if (this.running.get(sessionId) === abort) this.running.delete(sessionId);
    }
  }

  /** Kill the session's running check; false when none runs. */
  cancel(sessionId: string): boolean {
    const abort = this.running.get(sessionId);
    if (!abort) return false;
    abort.abort();
    return true;
  }
}
