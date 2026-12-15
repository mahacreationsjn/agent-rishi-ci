import { agentEventToNewEvent } from "@agent-rishi/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Harness, startHarness, waitUntil } from "./support/harness";

/** Compacting before the next message, through the real server, runner and Fake provider. */
let h: Harness;
beforeAll(async () => {
  h = await startHarness({ github: { sync: false } });
});
afterAll(async () => {
  await h?.close();
});

it("compacts a nearly full conversation, then the message runs as its own turn", async () => {
  const id = await h.startFakeSession("Say hello");
  const { sessionRepo: repo, store } = h.server.services;
  const turns = () =>
    repo.rootTurnIds(repo.get(id)).flatMap((turnId) => repo.turn(id, turnId) ?? []);
  const before = turns().length;
  store.append([
    agentEventToNewEvent(id, {
      type: "usage.updated",
      threadId: repo.get(id).rootThreadId ?? "",
      usage: { contextTokens: 180_000, contextWindow: 200_000 },
    }),
  ]);

  const sent = await h.api("POST", `/sessions/${id}/messages`, {
    input: { text: "Say goodbye", attachments: [] },
    whenBusy: "queue",
  });
  expect(sent.body).toMatchObject({ status: "queued" });

  await waitUntil(() => turns().length === before + 2 && repo.get(id).status === "idle");
  expect(
    turns()
      .slice(before)
      .map((t) => [t.kind ?? "work", t.status]),
  ).toEqual([
    ["compact", "completed"],
    ["work", "completed"],
  ]);
});
