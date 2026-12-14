import type { Session } from "@agent-rishi/contracts";
import { expect, it, vi } from "vitest";
import { BudgetRelease, type BudgetReleaseDeps } from "../src/services/usage/release";
import { sampleSession } from "./helpers";

it("releases the rest when one step of a sweep fails", async () => {
  const queued = ["a", "b"].map((id, i) => ({
    session: { ...sampleSession, id, status: "queued", projectId: null } as Session,
    meta: { pending: { orderKey: i }, queuedBehind: [] },
  }));
  const released: string[] = [];
  const releaseAutomations = vi.fn(async () => {});
  const syncHeldSummaries = vi.fn();
  const log = vi.fn();
  const release = new BudgetRelease({
    runner: { isConnected: () => true },
    repo: { queuedWithMeta: () => queued },
    outbox: { listAll: () => [] },
    projects: {},
    sessions: {
      isClaimed: () => false,
      releaseHeldStart: async ({ id }: Session) => {
        if (id === "a") throw new Error("a can't start");
        released.push(id);
        return true;
      },
    },
    releaseRoleReplacements: async () => {
      throw new Error("the runner didn't answer");
    },
    releaseAutomations,
    syncHeldSummaries,
    log,
  } as unknown as BudgetReleaseDeps);

  // `wake` is called without waiting, so a sweep that rejects would end the server.
  await release.drain();

  expect(released).toEqual(["b"]);
  expect(releaseAutomations).toHaveBeenCalledOnce();
  expect(syncHeldSummaries).toHaveBeenCalledOnce();
  expect(log).toHaveBeenCalledTimes(2);
});
