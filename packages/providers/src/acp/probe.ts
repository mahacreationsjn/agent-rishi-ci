import type { ResolvedCommand } from "../util/exec";
import { scratchFolder } from "../util/scratch-folder";
import { startAgent } from "./process";
import type { AcpInitializeResult, AcpSessionSetup } from "./protocol";
import { AcpRpcError, METHOD_NOT_FOUND } from "./rpc";

/** How one short-lived ACP probe starts the agent and what it calls the CLI in errors. */
export interface AcpProbeTarget {
  args: readonly string[];
  label: string;
  timeoutMs?: number;
}

/** What a short-lived ACP probe showed. */
export interface AcpProbe {
  /** The CLI answered `initialize` with ACP version 1. */
  acp: boolean;
  /** What it reported in `initialize` (its capabilities). */
  info?: AcpInitializeResult;
  /** Why the ACP server didn't start, when it didn't. */
  error?: string;
}

/**
 * Start an ACP agent once and check it answers `initialize` with ACP version 1. Only the
 * handshake runs: no `authenticate`, no session and no model call. Never throws.
 */
export async function probeAcp(exe: ResolvedCommand, target: AcpProbeTarget): Promise<AcpProbe> {
  let stderr = "";
  try {
    const started = await startAgent(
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
        args: target.args,
        label: target.label,
        cwd: scratchFolder(),
        timeoutMs: target.timeoutMs ?? 20_000,
      },
    );
    await started.rpc.close();
    return { acp: true, info: started.info };
  } catch (error) {
    return { acp: false, error: failure(error, stderr) };
  }
}

/** What a short-lived ACP session reported about the account's models. */
export interface AcpModelListing {
  info?: AcpInitializeResult;
  /** The `session/new` result: its options list the account's models. */
  setup?: AcpSessionSetup;
  /** Why no list came back, when none did. */
  error?: string;
}

/**
 * Open one ACP session in Agent Rishi's own scratch folder, with no MCP servers, no
 * `authenticate` and no prompt, to read the account's models; close it and stop the process at
 * once. Never throws.
 */
export async function listAcpModels(
  exe: ResolvedCommand,
  target: AcpProbeTarget,
): Promise<AcpModelListing> {
  const timeoutMs = target.timeoutMs ?? 30_000;
  const cwd = scratchFolder();
  let stderr = "";
  let started: Awaited<ReturnType<typeof startAgent>> | undefined;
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
      { args: target.args, label: target.label, cwd, timeoutMs },
    );
    const { rpc, info } = started;
    const setup = await withTimeout(
      rpc.request<AcpSessionSetup>("session/new", { cwd, mcpServers: [] }),
      timeoutMs,
      target.label,
    );
    if (setup?.sessionId && info.agentCapabilities?.sessionCapabilities?.close) {
      await withTimeout(
        rpc.request("session/close", { sessionId: setup.sessionId }),
        5_000,
        target.label,
      ).catch(() => undefined);
    }
    return { info, setup: setup ?? {} };
  } catch (error) {
    return { ...(started ? { info: started.info } : {}), error: failure(error, stderr) };
  } finally {
    await started?.rpc.close();
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not answer within ${ms / 1000}s`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** An error and the last lines the CLI printed, short enough for a status line. */
function failure(error: unknown, stderr: string): string {
  const message = error instanceof Error ? error.message : String(error);
  return [message, stderr.trim().split(/\r?\n/).slice(-3).join(" ")]
    .filter(Boolean)
    .join(": ")
    .slice(0, 400);
}
