import { listAcpModels, probeAcp } from "../acp/probe";
import type { AcpInitializeResult, AcpSessionSetup } from "../acp/protocol";
import type { ResolvedCommand } from "../util/exec";

/**
 * The arguments that start Antigravity CLI's ACP server. `--process-per-session` is required:
 * without it `initialize` reports no MCP support, and Agent Rishi's tools are an HTTP MCP server.
 */
export const AGY_ACP_ARGS = ["acp", "--process-per-session", "--disable-telemetry"] as const;

/** What a short-lived `agy acp` showed. */
export interface AgyProbe {
  /** The CLI answered `initialize` with ACP version 1. */
  acp: boolean;
  info?: AcpInitializeResult;
  /** Why the ACP server didn't start, when it didn't. */
  error?: string;
}

/**
 * Start `agy acp` once and check it answers `initialize` with ACP version 1. Only the handshake
 * runs: no session (that would start the user's MCP servers and plugins), no model call. Never
 * throws.
 */
export async function probeAgy(
  exe: ResolvedCommand,
  opts: { timeoutMs?: number } = {},
): Promise<AgyProbe> {
  return probeAcp(exe, {
    args: AGY_ACP_ARGS,
    label: "Antigravity CLI",
    timeoutMs: opts.timeoutMs,
  });
}

/** What a short-lived `agy acp` session reported about the account's models. */
export interface AgyModelListing {
  info?: AcpInitializeResult;
  /** The `session/new` result: its `model` and `thought_level` options list the models. */
  setup?: AcpSessionSetup;
  /** Why no list came back, when none did. */
  error?: string;
}

/**
 * Antigravity CLI lists the account's models only in a session, so open one just for that: in
 * Agent Rishi's own scratch folder, with its strict settings (`--cli_dir_name`), no MCP servers of
 * Agent Rishi's and no `authenticate` (a signed-out CLI fails `session/new`; no browser login
 * opens). No prompt is sent, so no model is called. The session is closed and the process
 * stopped at once. Never throws.
 */
export async function listAgyModels(
  exe: ResolvedCommand,
  opts: { cliDir?: string; timeoutMs?: number } = {},
): Promise<AgyModelListing> {
  return listAcpModels(exe, {
    args: [...AGY_ACP_ARGS, ...(opts.cliDir ? ["--cli_dir_name", opts.cliDir] : [])],
    label: "Antigravity CLI",
    timeoutMs: opts.timeoutMs,
  });
}
