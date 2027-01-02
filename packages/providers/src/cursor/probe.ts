import type { AcpModel } from "../acp/config";
import { startAgent } from "../acp/process";
import type { AcpInitializeResult } from "../acp/protocol";
import { AcpRpcError, METHOD_NOT_FOUND } from "../acp/rpc";
import { type ResolvedCommand, runCommand } from "../util/exec";
import { cursorLoginRequired, grokLoginRequired, readCursorLogin } from "./detect";
import { CURSOR_CLIENT_CAPABILITIES } from "./extensions";
import type { CursorCliKind } from "./locate";
import { parseModelList } from "./models";

/** What a short-lived ACP server check showed. */
export interface CursorProbe {
  /** The CLI answered `initialize`: it has the `acp` command. */
  acp: boolean;
  models: AcpModel[];
  current?: string;
  /** Why the ACP server didn't start, when it didn't. */
  error?: string;
  /** What the CLI reported in `initialize` (its capabilities). */
  info?: AcpInitializeResult;
  /**
   * `status` said signed in, but listing models asked for a login: the stored login can't be
   * used, and an ACP `authenticate` would open the browser.
   */
  loginRequired?: boolean;
}

/**
 * Start the ACP server once and check that it answers `initialize` (which also reports its
 * capabilities), then read the account's models with `--list-models` when `status` says it is
 * signed in. No session is opened and no model is called, and `authenticate` is never sent.
 * Never throws.
 */
export async function probeCursor(
  exe: ResolvedCommand,
  opts: { signedIn?: boolean; timeoutMs?: number; kind?: CursorCliKind },
): Promise<CursorProbe> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const kind = opts.kind ?? "cursor";
  const signedIn = opts.signedIn ?? (await readCursorLogin(exe, timeoutMs)).loggedIn === true;
  let stderr = "";
  let started: Awaited<ReturnType<typeof startAgent>> | undefined;
  const result: CursorProbe = { acp: false, models: [] };
  try {
    started = await startAgent(
      exe,
      {
        onNotification: () => {},
        onRequest: async () => {
          throw new AcpRpcError(METHOD_NOT_FOUND, "not supported");
        },
        onExit: (_code, tail) => {
          stderr = tail;
        },
      },
      {
        args: ["acp"],
        label: kind === "grok" ? "Grok Build (formerly Cursor)" : "Cursor",
        // No `authMethod`: never trigger a browser login from background probes.
        // Only old Cursor opts into `_meta.subagents`; Grok Build's schema is unconfirmed.
        ...(kind === "cursor" ? { clientCapabilities: CURSOR_CLIENT_CAPABILITIES } : {}),
        timeoutMs,
      },
    );
    result.acp = true;
    result.info = started.info;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result.error = [message, stderr.trim().split(/\r?\n/).slice(-3).join(" ")]
      .filter(Boolean)
      .join(": ")
      .slice(0, 400);
  }
  await started?.rpc.close();
  if (signedIn) {
    const run = await runCommand(exe, ["--list-models"], { timeoutMs });
    const output = `${run.stdout}\n${run.stderr}`;
    if (kind === "grok" && grokLoginRequired(output)) {
      result.loginRequired = true;
    } else if (run.code === 0) {
      Object.assign(result, parseModelList(run.stdout));
    } else if (cursorLoginRequired(run.code, output)) {
      result.loginRequired = true;
    }
  }
  return result;
}
