import type { ServerConnectionRegistry } from "@agent-rishi/contracts";
import type { BridgeHost } from "./ipc";
import type { ServerConnectionRegistryStore } from "./server-registry";

/** The saved servers as the bridge offers them: every change is told to the window. */
export function serverBridge(deps: {
  registry: () => ServerConnectionRegistryStore;
  /** The open SSH tunnel, if any. */
  tunnel: () => { connectionId: string; localUrl: string } | null | undefined;
  changed: () => void;
  switchTo: NonNullable<BridgeHost["servers"]>["switchTo"];
}): NonNullable<BridgeHost["servers"]> {
  const told = <T>(result: T): T => {
    deps.changed();
    return result;
  };
  return {
    list: () => deps.registry().list(),
    add: (input) => told(deps.registry().add(input)),
    update: (id, patch) => told(deps.registry().update(id, patch)),
    remove: (id) => told(deps.registry().remove(id)),
    test: async (id) => {
      const tunnel = deps.tunnel();
      const url = tunnel?.connectionId === id ? tunnel.localUrl : undefined;
      return told(await deps.registry().test(id, url));
    },
    switchTo: deps.switchTo,
  };
}

/**
 * What a remote server's UI is told of the saved servers: enough to show and switch them. Their
 * addresses and why one failed are this computer's.
 */
export function redactedServers(registry: ServerConnectionRegistry): ServerConnectionRegistry {
  return {
    ...registry,
    connections: registry.connections.map((connection) => ({
      ...connection,
      url: null,
      ssh: null,
      wsl: null,
      keychainRef: null,
      lastError: null,
    })),
  };
}
