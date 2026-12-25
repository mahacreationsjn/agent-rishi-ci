import { isIP } from "node:net";
import type { ServerConnectionRegistry } from "@agent-rishi/contracts";
import type { BridgeHost } from "./ipc";
import type { ServerConnectionRegistryStore } from "./server-registry";

export const INSECURE_URL =
  "Use an https:// address for a server on another computer: its sign-in and pages would cross the network unencrypted";

/**
 * True for an address the app may load in its window and send a credential to: https, or http
 * on this computer (the local server, a WSL server, an SSH tunnel's end).
 */
export function isSecureServerUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol === "https:") return true;
    if (url.protocol !== "http:") return false;
    const host = url.hostname.replace(/^\[|\]$/g, "");
    // An address, not a name that starts like one (`127.0.0.1.example.com`).
    return host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
  } catch {
    return false;
  }
}

/** The saved servers as the bridge offers them: every change is told to the window. */
export function serverBridge(deps: {
  registry: () => ServerConnectionRegistryStore;
  /** A server's open SSH tunnel, if any. */
  tunnel: (id: string) => { localUrl: string } | null | undefined;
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
    test: async (id) => told(await deps.registry().test(id, deps.tunnel(id)?.localUrl)),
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
