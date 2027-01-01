import { listAcpModels, probeAcp } from "../acp/probe";
import type { AcpInitializeResult, AcpSessionSetup } from "../acp/protocol";
import type { ResolvedCommand } from "../util/exec";

/** The arguments that start Gemini CLI's ACP server. */
export const GEMINI_ACP_ARGS = ["--acp"] as const;

/** What a short-lived `gemini --acp` showed. */
export interface GeminiProbe {
  /** The CLI answered `initialize` with ACP version 1. */
  acp: boolean;
  /** What it reported in `initialize` (its capabilities). */
  info?: AcpInitializeResult;
  /** Why the ACP server didn't start, when it didn't. */
  error?: string;
}

/**
 * Start `gemini --acp` once and check it answers `initialize` with ACP version 1. Only the
 * handshake runs: no `authenticate` (it would rewrite the user's Gemini settings), no session
 * (that would save a session file and start the user's MCP servers and hooks), no model call.
 * Never throws.
 */
export async function probeGemini(
  exe: ResolvedCommand,
  opts: { timeoutMs?: number } = {},
): Promise<GeminiProbe> {
  return probeAcp(exe, {
    args: GEMINI_ACP_ARGS,
    label: "Gemini CLI",
    timeoutMs: opts.timeoutMs,
  });
}

/** What a short-lived `gemini --acp` session reported about the account's models. */
export interface GeminiModelListing {
  info?: AcpInitializeResult;
  /** The `session/new` result: its `models` list the account's models. */
  setup?: AcpSessionSetup;
  /** Why no list came back, when none did. */
  error?: string;
}

/**
 * Gemini CLI lists the account's models only in a session (`models.availableModels`), so open
 * one just for that, in Agent Rishi's own scratch folder, with none of Agent Rishi's MCP servers
 * and no `authenticate` (it would rewrite the login method in the user's settings): a CLI that
 * can't use its login fails `session/new`. No prompt is sent, so no model is called and no
 * token is spent. The session is closed and the process stopped at once. Only run it when there
 * is evidence of a login (`readGeminiAuth`), so a signed-out CLI is never asked to sign in.
 * Never throws.
 */
export async function listGeminiModels(
  exe: ResolvedCommand,
  opts: { timeoutMs?: number } = {},
): Promise<GeminiModelListing> {
  return listAcpModels(exe, {
    args: GEMINI_ACP_ARGS,
    label: "Gemini CLI",
    timeoutMs: opts.timeoutMs,
  });
}
