import { type AcpToolState, BUILTIN_KINDS } from "./items";

/**
 * Whether a call is a tool of a server that isn't one of the session's own (those were told apart
 * first, `isServersTool`). `saysWhose`: the agent reports the server of an MCP call, so one that
 * names none is the agent's own tool; from any other agent it may be anybody's.
 */
export function isOthersTool(state: AcpToolState, saysWhose: boolean): boolean {
  if (typeof state.kind === "string" && BUILTIN_KINDS.has(state.kind)) return false;
  if (state.mcp) return true;
  if (state.name) return /^mcp(?:__|_|:|\/)/i.test(state.name);
  return !saysWhose && !state.unidentified;
}
