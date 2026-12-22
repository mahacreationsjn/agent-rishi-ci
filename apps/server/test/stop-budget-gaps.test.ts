import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BudgetTarget } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import type { PendingSpend } from "../src/services/usage/spend-reservation";
import { UsageService } from "../src/services/usage/usage-service";
import { removeTree } from "./support/remove-tree";

/** What a Stop budget can't see in the ledger: models without a price, and videos being made. */
describe("Stop budgets and spend that isn't in the ledger", () => {
  let dir: string;
  let database: Database;
  let usage: UsageService;
  let pending: PendingSpend[];

  const target = (over: Partial<BudgetTarget> = {}): BudgetTarget => ({
    projectId: "p1",
    role: "agent",
    connection: "connection:con_cloud",
    sessionId: "s1",
    provider: "opencode",
    model: "somewhere/unknown-model",
    ...over,
  });
  const budget = (over: object = {}) => {
    const { settings } = usage.settingsResponse();
    usage.updateSettings({
      prices: settings.prices,
      rateLimitWarnPercent: settings.rateLimitWarnPercent,
      timezone: "UTC",
      revision: settings.revision,
      budgets: [
        {
          id: "b1",
          projectId: "p1",
          period: "daily",
          limitUsd: 5,
          warnAtPercent: 80,
          role: null,
          connection: null,
          perRun: false,
          stop: true,
          enabled: true,
          ...over,
        },
      ],
    });
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rishi-stop-gaps-"));
    database = openDatabase(join(dir, "agent-rishi.db"));
    pending = [];
    usage = new UsageService({
      db: database.db,
      store: new EventStore(database.db),
      settingsFile: join(dir, "usage-settings.json"),
      localConnection: (id) => id === "con_local",
      pendingSpend: () => pending,
    });
  });
  afterEach(async () => {
    usage.stop();
    database.close();
    await removeTree(dir);
  });

  it("hold a cloud model without a price, and say how to go on", () => {
    expect(usage.budgetGate(target())).toEqual([]);
    budget();
    const [hold] = usage.budgetGate(target());
    expect(hold?.reason).toContain("no price");
    expect(usage.budgetGate(target({ model: "anthropic/claude-opus-5-5" }))).toEqual([]);
  });

  it("leave models on this computer or network alone", () => {
    budget();
    expect(usage.budgetGate(target({ connection: "connection:con_local" }))).toEqual([]);
    const local = { connection: "sign-in:opencode", model: "ollama/qwen3" };
    expect(usage.budgetGate(target(local))).toEqual([]);
  });

  it("hold none that no Stop budget counts", () => {
    budget({ stop: false });
    expect(usage.budgetGate(target())).toEqual([]);
    budget({ projectId: "p2" });
    expect(usage.budgetGate(target())).toEqual([]);
  });

  it("count videos that are still being made", () => {
    budget();
    const video = target({ connection: "connection:video-x", provider: undefined, model: null });
    pending = [{ target: video, amountUsd: 3 }];
    expect(usage.budgetGate(video)).toEqual([]);
    pending = [...pending, { target: { ...video, sessionId: "s2" }, amountUsd: 3 }];
    expect(usage.budgetGate(video)[0]).toMatchObject({ budgetId: "b1", spentUsd: 6 });
    // Each session's own budget counts its own videos only.
    budget({ perRun: true });
    expect(usage.budgetGate(video)).toEqual([]);
  });
});
