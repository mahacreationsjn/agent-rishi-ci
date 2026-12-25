import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionSockets } from "../src/network/session-sockets";

class FakeSocket extends EventEmitter {
  destroyed = false;
  destroy() {
    this.destroyed = true;
    this.emit("close");
  }
}

describe("the sockets of browser sessions", () => {
  let sockets: SessionSockets;
  const opened: FakeSocket[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    sockets = new SessionSockets();
  });
  afterEach(() => {
    // Nothing is left to look after: no timer either.
    for (const socket of opened.splice(0)) socket.destroy();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
  const open = (live: () => boolean) => {
    const socket = new FakeSocket();
    opened.push(socket);
    sockets.add(socket as unknown as Socket, live);
    return socket;
  };

  it("close when their session ends, and only theirs", () => {
    let live = true;
    const [ended, other] = [open(() => live), open(() => true)];
    sockets.closeEnded();
    expect(ended.destroyed).toBe(false);
    live = false;
    sockets.closeEnded();
    expect([ended.destroyed, other.destroyed]).toEqual([true, false]);
  });

  it("close within a minute of the day a session runs out", () => {
    const until = Date.now() + 90_000;
    const socket = open(() => Date.now() < until);
    vi.advanceTimersByTime(60_000);
    expect(socket.destroyed).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(socket.destroyed).toBe(true);
  });
});
