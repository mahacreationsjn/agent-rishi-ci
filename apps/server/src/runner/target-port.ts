import type { RunnerCommandName } from "@agent-rishi/contracts";
import type { RunnerPort } from "../services/runner-port";

/** Commands that wait for the runner to come back; anything else fails while it is away. */
const WAKES: ReadonlySet<RunnerCommandName> = new Set([
  "session.start",
  "session.send",
  "workspace.prepare",
]);

/**
 * A port for a runner on a WSL or SSH target, which comes and goes: it is stopped with its last
 * session, and its machine may be off or still starting. Work for one of its sessions (or
 * waiting for it) links to it again first, and fails with the reason when that can't be done.
 * `port` is the runner's own port while the server has a client for it, else one that refuses.
 */
export function targetPort(port: () => RunnerPort, revive: () => Promise<void>): RunnerPort {
  return {
    describe: () => port().describe?.() ?? "The runner",
    remote: () => port().remote?.() ?? {},
    isConnected: () => port().isConnected(),
    runnerId: () => port().runnerId(),
    instanceId: () => port().instanceId?.() ?? null,
    providers: () => port().providers(),
    mcpProxyUrl: () => port().mcpProxyUrl(),
    apiConnections: () => port().apiConnections?.() === true,
    toolKinds: () => port().toolKinds?.() === true,
    osSandbox: () => port().osSandbox?.() === true,
    modelLimits: () => port().modelLimits?.() === true,
    waitForConnection: async (timeoutMs) => {
      // Starting a runner there takes its own time (`RemoteTargetsDeps.connectTimeoutMs`).
      if (!port().isConnected()) await revive();
      return port().waitForConnection(timeoutMs);
    },
    request: async (command, timeoutMs) => {
      if (!port().isConnected() && WAKES.has(command.name)) await revive();
      return port().request(command, timeoutMs);
    },
  };
}
