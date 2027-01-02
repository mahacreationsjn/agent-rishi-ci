import { AGENT_RISHI_VERSION } from "@agent-rishi/contracts";
import { agentCliEnv } from "../util/agent-env";
import { type ResolvedCommand, spawnResolved } from "../util/exec";
import { ACP_PROTOCOL_VERSION, type AcpInitializeResult } from "./protocol";
import { AcpRpc, AcpRpcError, type AcpRpcHandlers } from "./rpc";

export interface StartAgentOptions {
  /** Arguments that start the agent's ACP server, e.g. `["acp"]`. */
  args: readonly string[];
  /** Shown in errors: "Cursor". */
  label: string;
  /** Authentication method to run after `initialize` when the agent offers it. */
  authMethod?: string;
  /** Optional `_meta` sent with `authenticate` for `authMethod`. */
  authMeta?: Record<string, unknown>;
  /** Fail the handshake when `authMethod` is not offered by the agent. */
  requireAuthMethod?: boolean;
  /** Error message thrown when `requireAuthMethod` is true and `authMethod` is absent. */
  authMissingMessage?: string;
  /**
   * Started with the agent and awaited before `authenticate`: an error message stops the
   * handshake there (the agent never gets the chance to open a browser login).
   */
  authGuard?: () => Promise<string | undefined>;
  /**
   * Instead of `authMethod`: authenticate with credentials the session's API-key connection
   * carries, in the request's `_meta` (never the environment, so the agent's commands can't
   * read them). The agent must list `methodId`, or the start fails: it would otherwise run on
   * the CLI's own sign-in.
   */
  credentials?: { methodId: string; meta: Record<string, unknown> };
  /** Extra `clientCapabilities` fields (vendor flags). */
  clientCapabilities?: Record<string, unknown>;
  cwd?: string;
  /**
   * Extra env vars for the agent (`SessionOptions.env`), kept as given over the runner's
   * environment without Agent Rishi's own variables (`agentCliEnv`).
   */
  env?: Record<string, string>;
  timeoutMs?: number;
}

/** The client capabilities Agent Rishi advertises: the agent reads and writes files itself. */
export function clientCapabilities(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { fs: { readTextFile: false, writeTextFile: false }, terminal: false, ...extra };
}

/**
 * Spawn an ACP agent on stdio and complete the handshake: `initialize` (protocol version 1),
 * then `authenticate` with `authMethod` when the agent lists it, which reuses the login the
 * user already has (never credentials Agent Rishi holds). Rejects when the agent exits, answers an
 * error, or doesn't answer within `timeoutMs`; the process is stopped then.
 */
export async function startAgent(
  exe: ResolvedCommand,
  handlers: AcpRpcHandlers,
  opts: StartAgentOptions,
): Promise<{ rpc: AcpRpc; info: AcpInitializeResult }> {
  const child = spawnResolved(exe, opts.args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: agentCliEnv(opts.env),
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
  });
  const rpc = new AcpRpc(child, handlers, opts.label);
  const timeoutMs = opts.timeoutMs ?? 30_000;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(new AcpRpcError(-32000, `${opts.label} did not answer within ${timeoutMs / 1000}s`)),
      timeoutMs,
    );
    timer.unref?.();
  });
  // Runs while the agent starts; only consulted when there is an `authenticate` to send.
  const guard = opts.authMethod && opts.authGuard ? opts.authGuard().catch(() => undefined) : null;
  try {
    const info = await Promise.race([
      rpc.request<AcpInitializeResult>("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: clientCapabilities(opts.clientCapabilities),
        clientInfo: { name: "agent-rishi", title: "Agent Rishi", version: AGENT_RISHI_VERSION },
      }),
      timeout,
    ]);
    if (
      typeof info?.protocolVersion === "number" &&
      info.protocolVersion !== ACP_PROTOCOL_VERSION
    ) {
      throw new AcpRpcError(
        -32000,
        `${opts.label} speaks ACP version ${info.protocolVersion}; Agent Rishi speaks version ${ACP_PROTOCOL_VERSION}`,
      );
    }
    const methods = Array.isArray(info?.authMethods) ? info.authMethods : [];
    if (opts.credentials) {
      const { methodId, meta } = opts.credentials;
      if (!methods.some((m) => m?.id === methodId)) {
        throw new AcpRpcError(
          -32001,
          `${opts.label} doesn't offer ${methodId} sign-in, so it can't run on this connection`,
        );
      }
      await Promise.race([rpc.request("authenticate", { methodId, _meta: meta }), timeout]);
    } else if (opts.authMethod) {
      if (methods.some((m) => m?.id === opts.authMethod)) {
        const refused = guard ? await Promise.race([guard, timeout]) : undefined;
        if (refused) throw new AcpRpcError(-32001, refused);
        await Promise.race([
          rpc.request("authenticate", {
            methodId: opts.authMethod,
            ...(opts.authMeta ? { _meta: opts.authMeta } : {}),
          }),
          timeout,
        ]);
      } else if (opts.requireAuthMethod) {
        throw new AcpRpcError(
          -32001,
          opts.authMissingMessage ??
            `${opts.label} does not offer ${opts.authMethod} sign-in; sign in and try again.`,
        );
      }
    }
    return { rpc, info: info ?? {} };
  } catch (error) {
    void rpc.close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
