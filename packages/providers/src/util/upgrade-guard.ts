import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";

type UpgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

/**
 * Closes requests to switch to a protocol the server doesn't speak. The framework's own listener
 * leaves such a socket open with nobody listening to it, and the reset that ends it would then be an
 * error nobody handles, which ends the process. Call it once that listener is there.
 */
export function guardUpgrades(server: Server): void {
  const own = server.listeners("upgrade") as UpgradeListener[];
  server.removeAllListeners("upgrade");
  // One listener, as before: the framework answers refused upgrades only when it is the only one.
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => undefined);
    if (req.headers.upgrade?.toLowerCase() !== "websocket" || own.length === 0) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      setTimeout(() => socket.destroy(), 1_000).unref();
      return;
    }
    for (const listener of own) listener.call(server, req, socket, head);
  });
}
