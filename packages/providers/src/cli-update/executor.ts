import { homedir } from "node:os";
import { type ResolvedCommand, type RunResult, runCommand } from "../util/exec";
import { resolveNpm } from "../util/npm";
import { type RunNpmOptions, runNpm } from "../util/npm-run";
import type { CliUpdateSpec } from "./specs";
import { isExactSemver } from "./version";

/** Max time for a single update or rollback command (4 minutes). */
export const DEFAULT_CLI_UPDATE_TIMEOUT_MS = 4 * 60_000;
/** Budget for detection, PATH refresh, and model refresh around update and rollback commands. */
export const CLI_UPDATE_CHECKS_BUDGET_MS = 2 * 60_000;
/**
 * Single deadline covering the whole update lifecycle: initial command, checks, optional rollback
 * command, and post-rollback checks (10 minutes).
 */
export const DEFAULT_MAX_CLI_UPDATE_MS =
  DEFAULT_CLI_UPDATE_TIMEOUT_MS * 2 + CLI_UPDATE_CHECKS_BUDGET_MS;

export interface ExecuteCliUpdateOptions {
  spec: CliUpdateSpec;
  method: "npm" | "self";
  exe: ResolvedCommand;
  /** Exact target version for npm installs (defaults to `latest` when omitted). */
  version?: string;
  /** Override command timeout (default 4 minutes). */
  timeoutMs?: number;
  cwd?: string;
  /** Override npm binary resolution (tests). */
  resolveNpm?: () => ResolvedCommand | undefined;
  /** Override npm runner (tests). */
  runNpm?: (npm: ResolvedCommand, args: string[], opts: RunNpmOptions) => Promise<void>;
  /** Override self-update command runner (tests). */
  runCommand?: (
    cmd: ResolvedCommand,
    args: readonly string[],
    opts: { timeoutMs?: number; cwd?: string },
  ) => Promise<RunResult>;
}

export interface ExecuteCliUpdateResult {
  ok: boolean;
  command: string;
  timedOut: boolean;
  locked: boolean;
  error: string | null;
}

const FILE_LOCK_RE = /\b(EBUSY|EPERM|EACCES|text file busy|being used by another process)\b/i;

/**
 * Execute only a fixed, audited update (or rollback) command with `shell: false` and a bounded
 * timeout. Never touches sign-in files or user settings.
 */
export async function executeCliUpdate(
  opts: ExecuteCliUpdateOptions,
): Promise<ExecuteCliUpdateResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CLI_UPDATE_TIMEOUT_MS;
  const cwd = opts.cwd ?? homedir();

  if (opts.method === "npm") {
    const pkg = opts.spec.npmPackage;
    if (!pkg) {
      return {
        ok: false,
        command: "",
        timedOut: false,
        locked: false,
        error: `${opts.spec.displayName} has no official npm package.`,
      };
    }
    if (opts.version !== undefined && !isExactSemver(opts.version)) {
      return {
        ok: false,
        command: "",
        timedOut: false,
        locked: false,
        error: `Refused invalid version "${opts.version}" for ${pkg}.`,
      };
    }
    const target = opts.version ? `${pkg}@${opts.version}` : `${pkg}@latest`;
    const command = `npm install -g ${target}`;
    const npm = (opts.resolveNpm ?? resolveNpm)();
    if (!npm) {
      return {
        ok: false,
        command,
        timedOut: false,
        locked: false,
        error: "Could not find npm to update this CLI.",
      };
    }
    try {
      await (opts.runNpm ?? runNpm)(npm, ["install", "-g", target, "--no-audit", "--no-fund"], {
        cwd,
        timeoutMs,
        onLine: () => undefined,
      });
      return { ok: true, command, timedOut: false, locked: false, error: null };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        command,
        timedOut: /timed out/i.test(msg),
        locked: FILE_LOCK_RE.test(msg),
        error: msg,
      };
    }
  }

  // Confirmed self-update subcommand only.
  const subcommand = opts.spec.selfUpdateSubcommand;
  if (!subcommand || !/^[a-z][a-z0-9-]*$/.test(subcommand)) {
    return {
      ok: false,
      command: "",
      timedOut: false,
      locked: false,
      error: `${opts.spec.displayName} has no supported self-update command.`,
    };
  }
  const command = `${opts.spec.binaries[0] ?? opts.spec.providerId} ${subcommand}`;
  const run = opts.runCommand ?? runCommand;
  try {
    const res = await run(opts.exe, [subcommand], { timeoutMs, cwd });
    if (res.timedOut) {
      return {
        ok: false,
        command,
        timedOut: true,
        locked: false,
        error: `${command} timed out after ${Math.round(timeoutMs / 1000)}s.`,
      };
    }
    if (res.error) {
      const msg = res.error.message;
      return {
        ok: false,
        command,
        timedOut: false,
        locked: FILE_LOCK_RE.test(msg),
        error: msg,
      };
    }
    if (res.code !== 0) {
      const detail = (res.stderr || res.stdout).trim().split(/\r?\n/).slice(-2).join(" ");
      const msg = detail
        ? `${command} exited with code ${res.code}: ${detail.slice(0, 300)}`
        : `${command} exited with code ${res.code}.`;
      return {
        ok: false,
        command,
        timedOut: false,
        locked: FILE_LOCK_RE.test(msg),
        error: msg,
      };
    }
    return { ok: true, command, timedOut: false, locked: false, error: null };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      command,
      timedOut: /timed out/i.test(msg),
      locked: FILE_LOCK_RE.test(msg),
      error: msg,
    };
  }
}
