import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { GitCredential } from "@agent-rishi/contracts";
import { CommandError } from "../errors";
import { childEnv } from "../process/env";
import { killTree } from "../process/tree";
import { credentialArgs, credentialEnv, scrubCredential } from "./credentials";
import { guard, subcommand } from "./untrusted";

export interface GitOptions {
  /** Extra environment (e.g. `GIT_INDEX_FILE`). */
  env?: Record<string, string>;
  /** Written to stdin. */
  input?: string | Buffer;
  /** Default 60s. */
  timeoutMs?: number;
  /** Most bytes it may print (`MAX_OUTPUT`); more stops it with `git_output_too_large`. */
  maxBytes?: number;
  /** Exit codes that are not errors (e.g. `[0, 1]` for `diff --quiet`). */
  okCodes?: number[];
  /** A brokered credential for this git process only (`./credentials`). */
  credential?: GitCredential;
  /** Run the repository's hooks, as the user's own git would. Never with a credential. */
  hooks?: boolean;
  /** The repository is one inside an agent's worktree: obey none of its settings (`./untrusted`). */
  untrusted?: boolean;
  /** Flush written objects and refs to disk via command-line `core.fsync` (never edits user config). */
  fsync?: boolean;
}

/** Command-line fsync options for Agent Rishi's checkpoint writes (Git 2.36+). */
export const CHECKPOINT_FSYNC_ARGS = [
  "-c",
  "core.fsync=loose-object,reference",
  "-c",
  "core.fsyncMethod=fsync",
] as const;

/** All sessions share the runner's memory: far more than any diff or list that is shown. */
const MAX_OUTPUT = 256 * 1024 * 1024;
const MAX_ERROR = 1024 * 1024;

export interface GitResult {
  stdout: Buffer;
  stderr: string;
  code: number;
}

/** The error for a working directory that no longer exists (instead of `spawn git ENOENT`). */
export function cwdMissing(cwd: string): CommandError {
  return new CommandError("cwd_missing", `${cwd} does not exist on this runner`);
}

/**
 * The error for a git command run outside any repository, such as in a session that runs in
 * place in a project folder without git, instead of `git_failed`.
 */
export function notARepo(cwd: string): CommandError {
  return new CommandError("not_a_repo", `${cwd} is not a git repository`);
}

/** Git's own message for a folder outside any repository (`LC_ALL=C` keeps it in English). */
const NOT_A_REPO = /^fatal: not a git repository/m;

/**
 * Run `git` non-interactively: no terminal prompts, no credential manager windows, no pager,
 * no editor, stable output. Throws `CommandError("git_failed")` with stderr for unexpected
 * exit codes, `not_a_repo` when `cwd` isn't in a git repository, and `cwd_missing` when `cwd`
 * doesn't exist. A brokered `credential` is never in an error message.
 *
 * An agent can write the repository, so no program its settings name runs unless asked for: no
 * file monitor, and hooks only with `hooks`, never next to a credential, whose process they would
 * share, and never where a sandboxed agent worked (`./untrusted`).
 */
export async function git(cwd: string, args: string[], opts: GitOptions = {}): Promise<GitResult> {
  if (!existsSync(cwd)) throw cwdMissing(cwd);
  const { marked, env } = await guard(cwd, args, opts.untrusted === true, async (list) =>
    (await run(cwd, list, {})).stdout.toString("utf8"),
  );
  const hooks = opts.hooks === true && !marked && !opts.credential;
  const off = [
    "-c",
    "core.fsmonitor=false",
    ...(hooks ? [] : ["-c", "core.hooksPath=/dev/null"]),
    ...(opts.fsync ? CHECKPOINT_FSYNC_ARGS : []),
  ];
  return run(cwd, [...off, ...args], { ...opts, env: { ...env, ...opts.env } });
}

function run(cwd: string, args: string[], opts: GitOptions): Promise<GitResult> {
  const scrub = (text: string) => scrubCredential(text, opts.credential);
  const auth = opts.credential ? credentialArgs(opts.credential) : [];
  const name = subcommand(args);
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-c", "core.quotepath=off", ...auth, ...args], {
      cwd,
      windowsHide: true,
      env: childEnv({
        GIT_TERMINAL_PROMPT: "0",
        // Git Credential Manager: fail instead of opening a sign-in window (a background fetch).
        GCM_INTERACTIVE: "never",
        GIT_PAGER: "cat",
        GIT_EDITOR: "true",
        LC_ALL: "C",
        ...opts.env,
        ...(opts.credential ? credentialEnv(opts.credential) : {}),
      }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    let size = 0;
    let errSize = 0;
    const most = opts.maxBytes ?? MAX_OUTPUT;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) void killTree(child.pid, 200);
    }, opts.timeoutMs ?? 60_000);
    child.stdout.on("data", (d: Buffer) => {
      const fits = size <= most;
      size += d.length;
      if (size <= most) out.push(d);
      else if (fits) {
        out.length = 0;
        if (child.pid !== undefined) void killTree(child.pid, 200);
      }
    });
    child.stderr.on("data", (d: Buffer) => {
      errSize += d.length;
      if (errSize <= MAX_ERROR) err.push(d);
    });
    child.stdin.on("error", () => undefined);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(new CommandError("git_unavailable", `Could not run git: ${scrub(error.message)}`));
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      const stderr = scrub(Buffer.concat(err).toString("utf8").trim());
      const exit = code ?? -1;
      if (timedOut) {
        reject(new CommandError("git_timeout", `git ${name} timed out`));
      } else if (size > most) {
        const mb = Math.max(1, Math.round(most / (1024 * 1024)));
        reject(new CommandError("git_output_too_large", `git ${name} printed more than ${mb} MB`));
      } else if (exit === 128 && NOT_A_REPO.test(stderr)) {
        reject(notARepo(cwd));
      } else if (!(opts.okCodes ?? [0]).includes(exit)) {
        const fallback =
          !stderr && size > 0
            ? scrub(Buffer.concat(out).toString("utf8")).trim().slice(0, 4_096)
            : "";
        const detail = stderr || fallback || (signal ? `terminated by ${signal}` : "no output");
        reject(
          new CommandError(
            "git_failed",
            `git ${name} failed (${code ?? signal ?? exit}): ${detail}`,
          ),
        );
      } else {
        resolve({ stdout: Buffer.concat(out), stderr, code: exit });
      }
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

/** `git ...` and return trimmed stdout as text. */
export async function gitText(cwd: string, args: string[], opts?: GitOptions): Promise<string> {
  return (await git(cwd, args, opts)).stdout.toString("utf8").trim();
}

/** `git ...` returning true on exit 0, false on any failure. */
export async function gitOk(cwd: string, args: string[], opts?: GitOptions): Promise<boolean> {
  try {
    await git(cwd, args, opts);
    return true;
  } catch {
    return false;
  }
}

/** True when `cwd` is inside a git work tree. */
export function isWorkTree(cwd: string): Promise<boolean> {
  return gitOk(cwd, ["rev-parse", "--is-inside-work-tree"]);
}

/** Split NUL-separated output, dropping the trailing empty field. */
export function splitNul(buf: Buffer | string): string[] {
  const parts = buf.toString().split("\0");
  if (parts.at(-1) === "") parts.pop();
  return parts;
}
