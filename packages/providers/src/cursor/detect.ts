import path from "node:path";
import type { ProviderIssue, ProviderStatus } from "@agent-rishi/contracts";
import { brokenInstallMessage, type DetectExeOptions, lookupForDetect } from "../util/detect-exe";
import { type ResolvedCommand, runCommand } from "../util/exec";
import type { ExecutableLookup } from "../util/locate";
import {
  CURSOR_COMMANDS,
  type CursorCliKind,
  cursorBroken,
  cursorKindOfVersion,
  cursorOnly,
} from "./locate";
import type { CursorProbe } from "./probe";

/** Grok Build's installer, per platform. */
export function cursorInstallCommand(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32"
    ? "irm https://x.ai/cli/unified/install.ps1 | iex"
    : "curl -fsSL https://x.ai/cli/unified/install.sh | bash";
}

export interface CursorDetectOptions extends DetectExeOptions {
  /** Start the ACP server once to check it answers (and to list models). */
  probe?: (exe: ResolvedCommand, signedIn: boolean, kind: CursorCliKind) => Promise<CursorProbe>;
  /** Read for `CURSOR_API_KEY` / `CURSOR_AUTH_TOKEN` (default `process.env`); never logged. */
  env?: NodeJS.ProcessEnv;
}

export interface CursorLookup extends ExecutableLookup {
  kind?: CursorCliKind;
}

/**
 * Find a working Grok Build or old Cursor CLI (`grok`, `cursor-agent`, then `agent`, on PATH and
 * in their installers' folders), read its login with `status`, and check it has the `acp` command
 * (§14). The user's own login is reused; credentials are never read or copied. Never throws.
 */
export async function detectCursor(opts: CursorDetectOptions = {}): Promise<ProviderStatus> {
  const status: ProviderStatus = {
    providerId: "cursor",
    installed: false,
    version: null,
    executablePath: null,
    loggedIn: null,
    authMethod: null,
    account: null,
    loginExpiresAt: null,
    supported: false,
    issues: [],
    checkedAt: new Date().toISOString(),
  };
  const issues: ProviderIssue[] = [];
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const install = { kind: "install" as const, command: cursorInstallCommand() };
  const lookup = await findCursor({ ...opts, timeoutMs });
  const broken = lookup.broken.length > 0 ? { broken: lookup.broken } : {};
  const exe = lookup.command;
  if (!exe) {
    issues.push(
      lookup.broken.length > 0
        ? {
            code: "broken_install",
            message: brokenInstallMessage("Grok Build (formerly Cursor) CLI", lookup.broken),
            fix: install,
          }
        : {
            code: "not_installed",
            message:
              "Grok Build (formerly Cursor) CLI is not installed (no `grok`, `cursor-agent`, or `agent` on PATH).",
            fix: install,
          },
    );
    return { ...status, ...broken, issues };
  }
  const kind: CursorCliKind = lookup.kind ?? cursorKindOfVersion(lookup.version) ?? "cursor";
  const name = commandName(exe, kind);
  const label = kind === "grok" ? "Grok Build (formerly Cursor)" : "Cursor";
  const auth = await readCursorLogin(exe, timeoutMs, opts.env ?? process.env);
  let supported = true;
  const probe = await opts.probe?.(exe, auth.loggedIn === true, kind);
  if (probe && !probe.acp) {
    supported = false;
    issues.push({
      code: "version_unsupported",
      message: `This ${label} CLI${lookup.version ? ` ${lookup.version}` : ""} did not start its ACP server (\`${name} acp\`)${probe.error ? `: ${probe.error}` : ""}. Update it.`,
      fix: { kind: "upgrade", command: `${name} update` },
    });
  }
  // `status` says signed in, but the CLI asked for a login when the probe listed models.
  const loginUnusable = auth.loggedIn === true && probe?.loginRequired === true;
  if (auth.loggedIn === false || loginUnusable) {
    issues.push({
      code: "not_logged_in",
      message: loginUnusable ? cursorLoginMessage(name) : `The ${label} CLI is not signed in.`,
      fix: { kind: "login", command: `${name} login` },
    });
  } else if (auth.loggedIn === null) {
    issues.push({ code: "detect_failed", message: `Could not read \`${name} status\`.` });
  }
  return {
    ...status,
    installed: true,
    version: lookup.version,
    executablePath: exe.kind === "node-script" ? exe.script : exe.path,
    supported,
    loggedIn: loginUnusable ? false : auth.loggedIn,
    authMethod: auth.authMethod,
    account: auth.account,
    ...broken,
    issues,
  };
}

/**
 * Find `grok`, `cursor-agent`, or `agent` matching Grok Build's unified banner or Cursor's dated
 * build. Other programs called `grok` or `agent` are passed over (only `--version` runs on them)
 * and not reported as broken. When both are installed, Grok Build is preferred.
 */
export async function findCursor(opts: DetectExeOptions): Promise<CursorLookup> {
  if (opts.lookup || opts.executable) {
    const found = await lookupForDetect(CURSOR_COMMANDS[0], opts);
    if (opts.executable && found.command) {
      const checked = await cursorOnly(opts.timeoutMs)(found.command);
      if (checked.ok) {
        const kind = cursorKindOfVersion(checked.version) ?? "cursor";
        return { ...found, version: checked.version, kind };
      }
      return { ...found, kind: cursorKindOfVersion(found.version) ?? "cursor" };
    }
    const kind = found.command ? (cursorKindOfVersion(found.version) ?? "cursor") : undefined;
    return { ...found, ...(kind ? { kind } : {}) };
  }
  const broken: ExecutableLookup["broken"] = [];
  let dated: CursorLookup | undefined;
  for (const name of CURSOR_COMMANDS) {
    const found = await lookupForDetect(name, {
      ...opts,
      locate: { ...opts.locate, validate: cursorOnly(opts.timeoutMs) },
    });
    broken.push(...cursorBroken(found.broken));
    if (!found.command) continue;
    const kind = cursorKindOfVersion(found.version);
    if (kind === "grok") return { ...found, kind, broken };
    if (kind === "cursor" && !dated) dated = { ...found, kind };
  }
  return dated ? { ...dated, broken } : { version: null, broken };
}

/** `grok`, `cursor-agent`, or `agent`: the name to put in fix commands. */
export function commandName(exe: ResolvedCommand, kind?: CursorCliKind): string {
  if (kind === "grok") return "grok";
  const file = path.win32.basename(exe.kind === "node-script" ? exe.script : exe.path);
  const base = file.replace(/\.(exe|cmd|bat|ps1|js|mjs)$/i, "");
  if (base === "grok") return "grok";
  return base === "cursor-agent" ? "cursor-agent" : "agent";
}

/**
 * What the CLI prints when its stored login can't be used. Grok Build prints
 * "You are not authenticated." with exit code 0; old Cursor prints "Error: Authentication
 * required. Run 'agent login' ..." with a non-zero exit code.
 */
const LOGIN_REQUIRED =
  /you are not authenticated|authentication required|not (logged|signed) in|please (log|sign) ?in/i;

/** True when an old Cursor CLI command failed because its login can't be used. */
export function cursorLoginRequired(code: number | null, output: string): boolean {
  return code !== 0 && LOGIN_REQUIRED.test(output);
}

/** True when Grok Build output says it is signed out (even with exit code 0). */
export function grokLoginRequired(output: string): boolean {
  return LOGIN_REQUIRED.test(output);
}

/**
 * The message for a Grok Build or Cursor CLI whose login can't be used, with the command that
 * renews it. Matches the `auth` error kind (§7.3), so a failed session start reads as a sign-in
 * problem.
 */
export function cursorLoginMessage(name = "agent"): string {
  const label = name === "grok" ? "Grok Build (formerly Cursor)" : "Cursor";
  return `The ${label} CLI needs you to sign in again: run \`${name} login\`, then try again.`;
}

/**
 * Before a session's ACP `authenticate`: `--list-models` runs the same login check without
 * ever opening a browser. Returns the error to fail with when the login can't be used, so
 * Agent Rishi never starts a browser login on its own. Any other outcome lets the session go ahead.
 */
export async function cursorAuthGuard(
  exe: ResolvedCommand,
  timeoutMs = 15_000,
  kind: CursorCliKind = "cursor",
): Promise<string | undefined> {
  const run = await runCommand(exe, ["--list-models"], { timeoutMs });
  const output = `${run.stdout}\n${run.stderr}`;
  const unauthed =
    kind === "grok" ? grokLoginRequired(output) : cursorLoginRequired(run.code, output);
  return unauthed ? cursorLoginMessage(commandName(exe, kind)) : undefined;
}

/**
 * Run `status` and read the login from it (an API key or token in the environment counts).
 * Never throws; `loggedIn: null` when the output can't be read.
 */
export async function readCursorLogin(
  exe: ResolvedCommand,
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReturnType<typeof parseCursorStatus>> {
  const run = await runCommand(exe, ["status"], { timeoutMs });
  return parseCursorStatus(`${run.stdout}\n${run.stderr}`, run.code, env);
}

/**
 * Parse `status`: "Logged in as you@example.com" / "Not logged in" / "Not logged in: …". An API
 * key or auth token in the environment also signs the CLI in (only their presence is read).
 */
export function parseCursorStatus(
  output: string,
  exitCode: number | null,
  env: NodeJS.ProcessEnv = {},
): { loggedIn: boolean | null; authMethod: string | null; account: string | null } {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI colour codes.
  const text = output.replace(/\x1b\[[0-9;]*m/g, "");
  // Both bill the user's Cursor plan, like a login.
  const viaEnv = env.CURSOR_API_KEY ? "cursor_key" : env.CURSOR_AUTH_TOKEN ? "cursor_token" : null;
  if (
    /not (logged|signed) in|logged out|unauthenticated|please (log|sign) ?in|no (active )?session/i.test(
      text,
    )
  ) {
    return viaEnv
      ? { loggedIn: true, authMethod: viaEnv, account: null }
      : { loggedIn: false, authMethod: null, account: null };
  }
  if (/(logged|signed) in|authenticated/i.test(text)) {
    const email = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/.exec(text)?.[0] ?? null;
    return { loggedIn: true, authMethod: viaEnv ?? "cursor", account: email };
  }
  if (viaEnv) return { loggedIn: true, authMethod: viaEnv, account: null };
  if (exitCode !== null && exitCode !== 0 && text.trim()) {
    return { loggedIn: false, authMethod: null, account: null };
  }
  return { loggedIn: null, authMethod: null, account: null };
}
