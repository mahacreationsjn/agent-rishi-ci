import type { Session } from "@agent-rishi/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WaitingModels } from "../src/services/waiting/waiting-models";

const session = (id: string) => ({ id }) as Session;

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("looks for a model again by itself while the runner is connected", async () => {
  let connected = false;
  const release = vi.fn(async () => true);
  const syncNotices = vi.fn();
  const wakeHeld = vi.fn();
  const waiting = new WaitingModels({
    connected: () => connected,
    waiting: () => [session("a")],
    release,
    syncNotices,
    wakeHeld,
  });
  waiting.start();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(release).not.toHaveBeenCalled();

  connected = true;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(release).toHaveBeenCalledOnce();
  expect(syncNotices).toHaveBeenCalledOnce();
  expect(wakeHeld).toHaveBeenCalledOnce();

  waiting.stop();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(release).toHaveBeenCalledOnce();
});

it("starts the other sessions when one fails, and still updates the notices", async () => {
  const log = vi.fn();
  const syncNotices = vi.fn(() => {
    throw new Error("bad row");
  });
  const release = vi.fn(async ({ id }: Session) => {
    if (id === "a") throw new Error("no runner");
    return true;
  });
  new WaitingModels({
    connected: () => true,
    waiting: () => [session("a"), session("b")],
    release,
    syncNotices,
    log,
  }).wake();
  await vi.advanceTimersByTimeAsync(0);
  expect(release.mock.calls.map(([s]) => s.id)).toEqual(["a", "b"]);
  expect(syncNotices).toHaveBeenCalledOnce();
  expect(log.mock.calls.flat()).toEqual([
    "waiting models: session a: no runner",
    "waiting notices: bad row",
  ]);
});
