import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentEventToNewEvent } from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import { enforceItemBudgets } from "../src/services/factory/item-budget";
import {
  estimateTurnCostUsd,
  SpendReservationLedger,
} from "../src/services/usage/spend-reservation";
import { UsageService } from "../src/services/usage/usage-service";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

let env: FactoryEnv;
afterEach(() => env?.close());
const { enable, item, tick } = factorySteps(() => env);

describe("M3 Operational Caps & Pre-Dispatch Spend Reservations", () => {
  it("stops runaway builder sessions exceeding maxTurns or maxToolCalls as stuck and raises inbox card", async () => {
    env = createFactoryEnv({
      limits: {
        operationalCaps: {
          builder: { maxTurns: 2, maxToolCalls: 3, maxRetries: 2, maxExecutionMs: 60_000 },
        },
      },
    });
    enable("software_factory", { tuning: { specApproval: false } });
    const issue = env.gh.openIssue({
      projectId: env.project.id,
      title: "Runaway loop bug",
      author: "agent-rishi",
      labels: ["bug"],
    });
    await tick();
    const found = env.factory.data
      .items(env.project.id)
      .find((i) => i.issue?.number === issue.number);
    if (!found) throw new Error("expected bug item");
    const id = found.id;
    const sessionId = item(id).builderSessionId as string;

    // Record 3 turns in SQLite (> maxTurns 2) and 4 tool calls (> maxToolCalls 3).
    env.store.append([
      agentEventToNewEvent(sessionId, {
        type: "thread.started",
        thread: { id: "root" },
      }),
    ]);
    for (let i = 1; i <= 3; i++) {
      env.store.append([
        agentEventToNewEvent(sessionId, {
          type: "turn.started",
          threadId: "root",
          turnId: `t-${i}`,
        }),
      ]);
    }
    for (let i = 1; i <= 4; i++) {
      env.store.append([
        agentEventToNewEvent(sessionId, {
          type: "item.started",
          threadId: "root",
          turnId: "t-1",
          item: {
            kind: "tool_call",
            id: `tc-${i}`,
            toolKind: "command",
            toolName: "bash",
            command: "pnpm test",
            title: "run test",
            status: "completed",
          },
        }),
      ]);
    }

    await tick();
    expect(item(id)).toMatchObject({ stage: "failed", failureKind: "stuck" });
    expect(item(id).reason).toContain("Operational cap reached");
    expect(item(id).reason).toContain("turns 3 > 2");
    expect(item(id).reason).toContain("tool calls 4 > 3");
    expect(env.stopped).toContain(sessionId);
  });

  /** A builder at work on a new bug, with `calls` tool calls in one turn. */
  async function busyBuilder(title: string, calls: number): Promise<string> {
    enable("software_factory", { tuning: { specApproval: false } });
    const issue = env.gh.openIssue({
      projectId: env.project.id,
      title,
      author: "agent-rishi",
      labels: ["bug"],
    });
    await tick();
    const id = env.factory.data.items(env.project.id).find((i) => i.issue?.number === issue.number)
      ?.id as string;
    work(item(id).builderSessionId as string, calls);
    return id;
  }

  /** Append one turn with `calls` tool calls to a session. */
  function work(sessionId: string, calls: number) {
    const turnId = "t-busy";
    env.store.append([
      agentEventToNewEvent(sessionId, { type: "thread.started", thread: { id: "root" } }),
      agentEventToNewEvent(sessionId, { type: "turn.started", threadId: "root", turnId }),
      ...Array.from({ length: calls }, (_, i) =>
        agentEventToNewEvent(sessionId, {
          type: "item.started",
          threadId: "root",
          turnId,
          item: {
            kind: "tool_call",
            id: `busy-${i}`,
            toolKind: "command",
            toolName: "bash",
            command: "ls",
            title: "list",
            status: "completed",
          },
        }),
      ),
    ]);
  }

  it("stops no healthy builder when the project sets no cap", async () => {
    env = createFactoryEnv({});
    const id = await busyBuilder("Long but healthy", 300);
    await tick();
    expect(item(id).stage).toBe("building");
    expect(env.stopped).toEqual([]);
  });

  it("lets verifying work over a cap move on, as the spend cap does", async () => {
    env = createFactoryEnv({ limits: { operationalCaps: { builder: { maxToolCalls: 3 } } } });
    const id = await busyBuilder("Finished, but long", 2);
    env.factory.data.updateItem(id, (i) => ({ ...i, stage: "verifying" }));
    work(item(id).builderSessionId as string, 5);
    await enforceItemBudgets(
      env.factory.ctx,
      env.project,
      env.factory.data.loopOrNew(env.project.id, env.factory.ctx.now()),
    );
    expect(item(id).stage).toBe("verifying");
  });

  it("counts only the work since the item was last retried", async () => {
    env = createFactoryEnv({ limits: { operationalCaps: { builder: { maxToolCalls: 3 } } } });
    const id = await busyBuilder("Retried", 5);
    const later = new Date(Date.now() + 60_000).toISOString();
    env.factory.data.updateItem(id, (i) => ({ ...i, itemBudgetSince: later }));
    await tick();
    expect(item(id).stage).toBe("building");
  });

  it("excludes human spec-approval wait time from active execution duration caps", async () => {
    env = createFactoryEnv({
      limits: {
        operationalCaps: {
          builder: { maxTurns: 40, maxToolCalls: 120, maxRetries: 3, maxExecutionMs: 10_000 },
        },
      },
    });
    enable("software_factory", { tuning: { specApproval: true } });
    const issue = env.gh.openIssue({
      projectId: env.project.id,
      title: "Feature awaiting human approval",
      author: "agent-rishi",
      labels: ["enhancement"],
    });
    await tick();
    const found = env.factory.data
      .items(env.project.id)
      .find((i) => i.issue?.number === issue.number);
    if (!found) throw new Error("expected feature item");
    const id = found.id;
    const sessionId = item(id).builderSessionId as string;

    // Simulate one short completed turn (~0ms active time), then waiting 1 hour for human approval.
    env.store.append([
      agentEventToNewEvent(sessionId, {
        type: "thread.started",
        thread: { id: "root" },
      }),
      agentEventToNewEvent(sessionId, {
        type: "turn.started",
        threadId: "root",
        turnId: "t-1",
      }),
      agentEventToNewEvent(sessionId, {
        type: "turn.completed",
        threadId: "root",
        turnId: "t-1",
      }),
    ]);

    env.clock.offsetMs += 60 * 60_000;
    await tick();
    expect(item(id).stage).toBe("building");
    expect(env.stopped).not.toContain(sessionId);
  });

  it("reserves conservative pre-dispatch spend and releases cleanly on usage update or failure", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "ar-m3-usage-"));
    const db = openDatabase(join(dataDir, "agent-rishi.db"));
    const store = new EventStore(db.db);
    const usage = new UsageService({
      db: db.db,
      store,
      settingsFile: join(dataDir, "usage-settings.json"),
      enforceBudgets: true,
    });
    usage.start();
    try {
      const target = {
        projectId: "proj-1",
        role: "agent" as const,
        provider: "claude" as const,
        model: "claude-sonnet-4-5",
        connection: "connection:conn-1",
        sessionId: "sess-1",
      };
      const initial = usage.settingsResponse().settings;
      const estimated = estimateTurnCostUsd(target, initial.prices);
      expect(estimated).toBeGreaterThan(0);

      usage.updateSettings({
        prices: initial.prices,
        budgets: [
          {
            id: "b-daily",
            projectId: "proj-1",
            period: "daily",
            limitUsd: 0.5,
            warnAtPercent: 80,
            role: null,
            connection: null,
            perRun: false,
            stop: true,
            enabled: true,
          },
        ],
        rateLimitWarnPercent: initial.rateLimitWarnPercent,
        timezone: "UTC",
        failClosedUnpriced: true,
        revision: initial.revision,
      });

      expect(usage.budgetGate(target)).toEqual([]);
      usage.reserveSpend("op-1", { ...target, sessionId: "sess-a" }, 0.3);
      usage.reserveSpend("op-2", { ...target, sessionId: "sess-b" }, 0.25);

      const holds = usage.budgetGate(target);
      expect(holds).toHaveLength(1);
      expect(holds[0]?.budgetId).toBe("b-daily");

      // Releasing op-1 drops active reservations to $0.25 < $0.50, unblocking dispatch.
      usage.releaseSpend("op-1");
      expect(usage.budgetGate(target)).toEqual([]);

      // Unpriced Sarvam/Zen model still fails closed when failClosedUnpriced is true.
      const unpricedTarget = {
        projectId: "proj-1",
        role: "agent" as const,
        provider: "opencode" as const,
        model: "sarvam-unpriced-check",
        connection: "connection:conn-1",
        sessionId: "sess-c",
      };
      expect(usage.budgetGate(unpricedTarget)[0]?.budgetId).toBe(
        "unpriced:opencode:sarvam-unpriced-check",
      );

      // Direct ledger TTL pruning check.
      const ledger = new SpendReservationLedger(1_000);
      ledger.reserve("r1", { ...target, sessionId: "s1" }, 0.2, 10_000);
      expect(ledger.size).toBe(1);
      ledger.releaseSession("s1");
      expect(ledger.size).toBe(0);
    } finally {
      usage.stop();
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
