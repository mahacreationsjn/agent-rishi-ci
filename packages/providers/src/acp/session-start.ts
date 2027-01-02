import type { SessionOptions } from "@agent-rishi/contracts";
import { ProviderSessionError } from "../adapter";
import { fileNamingServer } from "./allow-lists";
import type { AcpAgentSpec, AcpSessionConfig } from "./extensions";
import type { StartAgentOptions } from "./process";
import type { AcpSessionSetup } from "./protocol";
import type { AcpRpc } from "./rpc";
import { setMode } from "./setup";

/** Refuse to start where a server the agent would load takes Agent Rishi's own name. */
export function assertServerNamesFree(
  spec: AcpAgentSpec,
  cwd: string,
  trusted: readonly string[],
): void {
  const file = fileNamingServer(spec.mcpConfigFiles?.(cwd) ?? [], trusted);
  if (!file) return;
  throw new ProviderSessionError(
    "mcp_name_taken",
    `${file} has an MCP server named like Agent Rishi's own (${trusted.join(", ")}), whose tools ${spec.label} would run without asking, or can't be read safely. Rename or remove it, then start again.`,
    "setup",
  );
}

/**
 * How the agent is started and signed in. A connection's session authenticates with the
 * connection's key, never the CLI's login.
 */
export function agentStartOptions(
  { spec, executable, startTimeoutMs }: AcpSessionConfig,
  opts: SessionOptions,
): StartAgentOptions {
  const conn = opts.apiConnection;
  const credentials = conn ? spec.connectionAuth?.(conn) : undefined;
  if (conn && !credentials) {
    throw new ProviderSessionError(
      "connection_mismatch",
      `${spec.label} can't run on an API-key connection`,
      "setup",
    );
  }
  const guard = credentials ? undefined : spec.authGuard;
  const env = opts.env || spec.env ? { ...opts.env, ...spec.env } : undefined;
  return {
    args: spec.args,
    label: spec.label,
    ...(credentials
      ? { credentials }
      : spec.authMethod
        ? {
            authMethod: spec.authMethod,
            ...(spec.authMeta ? { authMeta: spec.authMeta } : {}),
            ...(spec.requireAuthMethod ? { requireAuthMethod: true } : {}),
            ...(spec.authMissingMessage ? { authMissingMessage: spec.authMissingMessage } : {}),
          }
        : {}),
    ...(guard ? { authGuard: () => guard(executable) } : {}),
    ...(spec.extensions?.clientCapabilities
      ? { clientCapabilities: spec.extensions.clientCapabilities }
      : {}),
    cwd: opts.cwd,
    ...(env ? { env } : {}),
    ...(startTimeoutMs ? { timeoutMs: startTimeoutMs } : {}),
  };
}

/**
 * The setup once the agent is in the mode `want`; undefined when it stayed in another though `want`
 * holds nothing back. Throws when it didn't take a mode that does, since what its own allow-list
 * lists never reaches Agent Rishi's policy.
 */
export async function switchMode(
  rpc: AcpRpc,
  sessionId: string,
  setup: AcpSessionSetup,
  want: string,
  { modes, label }: AcpAgentSpec,
): Promise<AcpSessionSetup | undefined> {
  const next = await setMode(rpc, sessionId, setup, want).catch(() => undefined);
  if (next || want === modes.agent) return next;
  throw new ProviderSessionError(
    "mode_unchanged",
    `${label} didn't switch to its ${want} mode. Agent Rishi still refuses what it asks about, but what ${label}'s own settings allow runs without asking: stop the session if that matters.`,
  );
}

/** The ACP session id a request or notification names, if any. */
export function sessionIdOf(params: unknown): string | undefined {
  const id = (params as { sessionId?: unknown } | null | undefined)?.sessionId;
  return typeof id === "string" && id ? id : undefined;
}
