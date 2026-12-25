import type { Socket } from "node:net";

/** How often sockets of sessions that ran out are looked for. */
const SWEEP_MS = 60_000;

/**
 * The WebSockets that signed-in browsers have open. A session is checked when its socket opens and
 * never again, so whoever ends one (a sign-out, a new password, its last day) closes them here.
 */
export class SessionSockets {
  private readonly open = new Map<Socket, () => boolean>();
  private readonly timer = setInterval(() => this.closeEnded(), SWEEP_MS).unref();

  /** Keep `socket` for as long as `live` says that its session is. */
  add(socket: Socket, live: () => boolean): void {
    if (!this.open.has(socket)) socket.once("close", () => this.open.delete(socket));
    this.open.set(socket, live);
  }

  /** Close every socket whose session has ended. */
  closeEnded(): void {
    for (const [socket, live] of this.open) if (!live()) socket.destroy();
  }

  stop(): void {
    clearInterval(this.timer);
  }
}
