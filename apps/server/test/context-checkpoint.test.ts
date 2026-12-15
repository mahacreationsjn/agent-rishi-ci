import { agentEventToNewEvent } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nearlyFull } from "../src/services/sessions/context-checkpoint";
import { type ChecksEnv, createChecksEnv, until, user } from "./support/checks-env";

/**
 * A nearly full conversation is compacted before its next message (§7.1): the message waits in
 * the queue and goes once the compaction is over.
 */
describe("compacting before the next message", () => {
  let c: ChecksEnv;
  let id: string;
  let unsubscribe: () => void;

  beforeEach(async () => {
    c = createChecksEnv();
    id = c.newSession();
    // As `SessionLifecycle` does: what waits goes once a turn is over.
    unsubscribe = c.env.store.subscribe((events) => {
      if (events.some((e) => e.type === "agent.turn.completed")) {
        setImmediate(() => void c.sessions.flushOutbox(id));
      }
    });
    const first = c.turn(id, user("Add the feature"));
    await until(c.ended(id, first));
  });
  afterEach(async () => {
    unsubscribe();
    await c.close();
  });

  const fill = (contextTokens: number, contextWindow?: number) => {
    const threadId = c.env.repo.get(id).rootThreadId ?? "";
    c.env.store.append([
      agentEventToNewEvent(id, {
        type: "usage.updated",
        threadId,
        usage: { contextTokens, ...(contextWindow ? { contextWindow } : {}) },
      }),
    ]);
  };
  const compactions = () =>
    c.env.repo
      .rootTurnIds(c.env.repo.get(id))
      .filter((t) => c.env.repo.turn(id, t)?.kind === "compact").length;
  const send = (text: string, whenBusy: "queue" | "reject" = "queue") =>
    c.sessions.send(id, { input: user(text), whenBusy });

  it("compacts first, and then sends the message", async () => {
    fill(150_000, 200_000);
    expect((await send("Now the docs")).status).toBe("queued");
    await until(() => c.sends().length === 1);
    expect(compactions()).toBe(1);
    expect(c.sends().map((m) => m.text)).toEqual(["Now the docs"]);
  });

  it("sends at once while there is room, and when the context isn't known", async () => {
    fill(100_000, 200_000);
    expect((await send("Now the docs")).status).toBe("sent");
    expect(compactions()).toBe(0);
  });

  it("tells a wake to come back later", async () => {
    fill(150_000, 200_000);
    await expect(send("Updates", "reject")).rejects.toMatchObject({ code: "turn_running" });
    await until(() => compactions() === 1);
    expect(c.sends()).toEqual([]);
  });

  it("does nothing when it is switched off", async () => {
    c.settings.sessions.compactWhenFull = false;
    fill(150_000, 200_000);
    expect((await send("Now the docs")).status).toBe("sent");
    expect(compactions()).toBe(0);
  });

  it("isn't tried again right after a compaction that freed nothing", async () => {
    fill(150_000, 200_000);
    await send("Now the docs");
    await until(() => c.sends().length === 1 && c.env.repo.get(id).status === "idle");
    fill(150_000, 200_000);
    expect((await send("And the tests")).status).toBe("sent");
    expect(compactions()).toBe(1);
  });
});

describe("nearlyFull", () => {
  it("is from 72% of the context window, and never without its size", () => {
    expect(nearlyFull({ contextTokens: 144_000, contextWindow: 200_000 })).toBe(true);
    expect(nearlyFull({ contextTokens: 143_999, contextWindow: 200_000 })).toBe(false);
    expect(nearlyFull({ contextTokens: 900_000 })).toBe(false);
    expect(nearlyFull(null)).toBe(false);
  });
});
