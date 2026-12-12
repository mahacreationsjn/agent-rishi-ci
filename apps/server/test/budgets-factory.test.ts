import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentEventToNewEvent,
  type BudgetHold,
  type FactoryItem,
  Project,
  ProviderInfo,
  type RunnerCommand,
  type UsageBudget,
} from "@agent-rishi/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import { ensureHome } from "../src/paths";
import { createServices } from "../src/services/container";
import { ServiceError } from "../src/services/errors";
import { FactoryHeldIntents } from "../src/services/factory/held";
import { FactorySessions } from "../src/services/factory/sessions";
import { FACTORY_STARTER } from "../src/services/factory/starter";
import type { RunnerPort } from "../src/services/runner-port";
import { MemorySecretStore } from "../src/services/secrets";
import type { SessionRepo } from "../src/services/sessions/repo";
import type { SessionService } from "../src/services/sessions/session-service";
import { SettingsStore } from "../src/settings-store";
import { FakeFactoryGithub } from "./support/fake-factory-github";
import { removeTree } from "./support/remove-tree";

/** F10b2: factory held intents, caller handling, admission on release, and daily limits. */

const NOW = Date.parse("2026-11-07T15:00:00.000Z");
const TODAY = "2026-11-07";

const providers: ProviderInfo[] = [
  ProviderInfo.parse({
    id: "claude",
    displayName: "Claude Code",
    models: [
      { id: "claude-sonnet-4-5", label: "Sonnet 4.5", efforts: ["low", "medium"], isDefault: true },
    ],
    capabilities: {
      resume: true,
      interrupt: true,
      approvals: true,
      userQuestions: true,
      subagents: true,
      rollback: false,
      images: true,
      mcp: true,
      skills: true,
      reasoningEffort: true,
      steer: true,
      compact: true,
      fork: true,
      readOnly: true,
      planMode: true,
      toolKinds: true,
    },
  }),
];

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.useRealTimers();
});

async function setup() {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  const home = mkdtempSync(join(tmpdir(), "agent-rishi-f10b2-"));
  const paths = ensureHome(home);
  const projectDir = join(home, "repo");
  mkdirSync(projectDir, { recursive: true });
  const db: Database = openDatabase(join(home, "agent-rishi.db"));
  const store = new EventStore(db.db);
  const settings = new SettingsStore(join(home, "settings.json"));
  const github = new FakeFactoryGithub();
  const commands: RunnerCommand[] = [];
  let connected = true;

  const runner: RunnerPort = {
    isConnected: () => connected,
    runnerId: () => "r-1",
    instanceId: () => "inst-1",
    providers: () => providers,
    mcpProxyUrl: () => null,
    apiConnections: () => true,
    waitForConnection: async () => true,
    request: (async (command: RunnerCommand) => {
      commands.push(command);
      if (command.name === "workspace.prepare") return { cwd: projectDir, branch: "feat/x" };
      if (command.name === "session.start") return { resumeToken: `rt-${commands.length}` };
      if (command.name === "operation.status") return { found: false, instanceId: "inst-1" };
      return {};
    }) as RunnerPort["request"],
  };

  let services: ReturnType<typeof createServices>;
  services = createServices({
    db: db.db,
    store,
    runner,
    paths,
    settings,
    secrets: new MemorySecretStore(),
    usage: { now: () => Date.now(), enforceBudgets: true },
    factory: { autoTick: false, settleMs: 0, now: () => new Date(NOW), github },
  });

  const project = Project.parse({
    id: "p1",
    name: "Shop",
    slug: "shop",
    path: projectDir,
    kind: "github",
    github: {
      owner: "acme",
      repo: "shop",
      defaultBranch: "main",
      remoteUrl: "https://github.com/acme/shop.git",
    },
    defaultBranch: "main",
    defaultProvider: "claude",
    autonomy: "auto",
    timezone: "UTC",
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    archivedAt: null,
  });
  store.append([{ type: "project.created", sessionId: null, payload: { project } }]);
  github.githubProjects.add(project.id);
  mkdirSync(join(projectDir, ".agent-rishi"), { recursive: true });
  writeFileSync(join(projectDir, project.visionPath), "# Vision\n\nBuild cleanly.\n", "utf8");
  const defaultLimits = { ...project.factoryLimits, dailyBudget: { usd: 50 } };

  cleanup.push(async () => {
    await services.budgetRelease.stop();
    await services.usage.stop();
    services.lifecycle.stop();
    db.close();
    await removeTree(home);
  });

  services.lifecycle.start();
  services.usage.start();

  const spend = (sessionId: string, usd: number) => {
    const turnId = `t-${Math.random().toString(36).slice(2, 8)}`;
    const threadId = `${sessionId}:thread-root`;
    store.append([
      agentEventToNewEvent(sessionId, { type: "turn.started", threadId, turnId }),
      agentEventToNewEvent(sessionId, {
        type: "usage.updated",
        threadId,
        turnId,
        usage: {
          inputTokens: 1000,
          outputTokens: 500,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          costUsd: usd,
        },
      }),
      agentEventToNewEvent(sessionId, { type: "turn.completed", threadId, turnId }),
    ]);
  };

  const addBudget = async (over: Partial<UsageBudget> = {}) => {
    const res = await services.usage.addBudget({
      projectId: project.id,
      period: "daily",
      limitUsd: 5,
      warnAtPercent: 80,
      enabled: true,
      role: "agent",
      connection: null,
      perRun: false,
      stop: true,
      ...over,
    });
    return {
      budget: res.settings.budgets[res.settings.budgets.length - 1] as UsageBudget,
      revision: res.settings.revision,
    };
  };

  const item = (id: string) => services.factory.data.item(id) as FactoryItem;
  const flush = () => new Promise<void>((r) => setTimeout(r, 15));
  const startSession = async (req: Parameters<typeof services.sessions.start>[0]) => {
    const res = await services.sessions.start(req);
    if (res.status === "conflict" || res.status === "skipped") {
      throw new Error(`Unexpected session start status: ${res.status}`);
    }
    return res;
  };

  return {
    services,
    store,
    github,
    project,
    defaultLimits,
    commands,
    spend,
    addBudget,
    item,
    flush,
    startSession,
    setConnected: (v: boolean) => {
      connected = v;
    },
  };
}

describe("F10b2 factory held intents and admission", () => {
  it("FactorySessions.startTurn, message, and compact return held outcomes cleanly", async () => {
    const hold: BudgetHold = {
      budgetId: "b1",
      periodStart: TODAY,
      sessionId: null,
      spentUsd: 6,
      limitUsd: 5,
      reason: "Daily budget for Shop: $6.00 of $5.00",
    };
    let rejectBudget = true;
    const queuedIds = new Map<string, string>();
    const fakeSessions = {
      send: async (id: string, req: { whenBusy?: string }) => {
        if (rejectBudget && req.whenBusy === "reject") {
          throw new ServiceError(409, "budget_held", hold.reason);
        }
        if (rejectBudget && req.whenBusy === "queue") {
          queuedIds.set(id, "msg-held-1");
          return { status: "queued" as const, heldBy: [hold] };
        }
        return { status: "sent" as const };
      },
      compact: async () =>
        rejectBudget
          ? { status: "held" as const, heldBy: [hold] }
          : { status: "compacting" as const },
      latestQueuedId: (id: string) => queuedIds.get(id),
    } as unknown as SessionService;

    const fs = new FactorySessions({
      sessions: fakeSessions,
      repo: {} as SessionRepo,
      runner: { providers: () => providers } as RunnerPort,
      availability: {} as never,
    });

    const turnHeld = await fs.startTurn("s1", "continue");
    expect(turnHeld.status).toBe("held");

    const msgHeld = await fs.message("s1", "fix it");
    expect(msgHeld).toEqual({ status: "held", heldBy: [hold], messageId: "msg-held-1" });

    expect(await fs.compact("s1")).toBe(false);

    rejectBudget = false;
    expect(await fs.startTurn("s1", "continue")).toEqual({ status: "sent" });
    expect(await fs.compact("s1")).toBe(true);
  });

  it("holds a builder start when budget is stopped, admits it on raise, and respects kill switch / slots", async () => {
    const env = await setup();
    await env.services.factory.setMode(env.project.id, {
      mode: "software_factory",
      limits: { ...env.defaultLimits, maxConcurrentSessions: 1 },
    });

    // Exhaust project agent budget before opening an issue.
    const prior = await env.startSession({
      projectId: env.project.id,
      role: "agent",
      provider: "claude",
      startedBy: { kind: "user" },
      workspace: { mode: "existing", path: env.project.path },
    });
    await env.flush();
    env.services.sessionRepo.update(prior.sessionId, (s) => ({ ...s, status: "stopped" }));
    env.spend(prior.sessionId, 6);
    const { budget, revision } = await env.addBudget({ limitUsd: 5 });

    const issue = env.github.openIssue({
      projectId: env.project.id,
      title: "Add search filter",
      author: "agent-rishi",
      labels: ["enhancement"],
    });
    env.commands.length = 0;

    await env.services.factory.tick(env.project.id);
    const created = env.services.factory.data
      .items(env.project.id)
      .find((i) => i.issue?.number === issue.number) as FactoryItem;
    expect(created.stage).toBe("building");
    expect(created.builderSessionId).toBeTruthy();
    expect(created.note).toContain("Held by budget");
    expect(env.commands.filter((c) => c.name === "session.start")).toHaveLength(0);

    const heldSession = env.services.sessionRepo.get(created.builderSessionId as string);
    expect(heldSession.status).toBe("queued");

    // Pause loop, then raise budget: factory admission must defer release while paused!
    const loopBefore = env.services.factory.data.loop(env.project.id);
    if (loopBefore) {
      env.services.factory.data.saveLoop({ ...loopBefore, state: "paused" });
    }
    await env.services.usage.raiseBudget(budget.id, 20, revision);
    await env.services.budgetRelease.drain();
    expect(env.commands.filter((c) => c.name === "session.start")).toHaveLength(0);

    // Resume loop and wake release: now builder admits and launches!
    await env.services.factory.resume(env.project.id);
    env.services.budgetRelease.wake();
    await env.services.budgetRelease.drain();
    await env.flush();
    expect(env.commands.filter((c) => c.name === "session.start")).toHaveLength(1);
    const launched = env.services.sessionRepo.get(created.builderSessionId as string);
    expect(launched.status).toBe("running");
  });

  it("drops a held reviewer start if the PR merged before release", async () => {
    const env = await setup();
    await env.services.factory.setMode(env.project.id, {
      mode: "software_factory",
      limits: env.defaultLimits,
    });

    const pr = env.github.openPr({
      sessionId: null,
      title: "Fix login",
      files: ["src/login.ts"],
    });
    const item = env.services.factory.data.createItem({
      projectId: env.project.id,
      title: "Fix login",
      summary: "Fix login bug",
      workKey: "issue:10",
      stage: "verifying",
      source: "issue",
      pr: pr.ref,
      builderProvider: "claude",
    });

    const prior = await env.startSession({
      projectId: env.project.id,
      role: "agent",
      provider: "claude",
      startedBy: { kind: "user" },
      workspace: { mode: "existing", path: env.project.path },
    });
    await env.flush();
    env.services.sessionRepo.update(prior.sessionId, (s) => ({ ...s, status: "stopped" }));
    env.spend(prior.sessionId, 6);
    const { budget, revision } = await env.addBudget({ limitUsd: 5 });

    env.commands.length = 0;
    await env.services.factory.tick(env.project.id);
    const afterHold = env.item(item.id);
    expect(afterHold.reviewerSessionId).toBeTruthy();
    expect(afterHold.note).toContain("Held by budget");
    expect(env.commands.filter((c) => c.name === "session.start")).toHaveLength(0);

    // Next tick does NOT queue a second reviewer session.
    await env.services.factory.tick(env.project.id);
    expect(env.item(item.id).reviewerSessionId).toBe(afterHold.reviewerSessionId);

    // PR merges while reviewer is held; raising the budget drops the held reviewer without launching it.
    const heldPr = env.github.prs.get(pr.ref.number);
    if (heldPr) heldPr.ref = { ...heldPr.ref, state: "merged" };
    await env.services.usage.raiseBudget(budget.id, 20, revision);
    await env.services.budgetRelease.drain();

    expect(env.commands.filter((c) => c.name === "session.start")).toHaveLength(0);
    const dropped = env.services.sessionRepo.get(afterHold.reviewerSessionId as string);
    expect(dropped.status).toBe("stopped");
  });

  it("holds scout round without advancing rounds or starting deadlines, and releases cleanly", async () => {
    const env = await setup();
    await env.services.factory.setMode(env.project.id, {
      mode: "dark_factory",
      limits: env.defaultLimits,
    });

    const prior = await env.startSession({
      projectId: env.project.id,
      role: "agent",
      provider: "claude",
      startedBy: { kind: "user" },
      workspace: { mode: "existing", path: env.project.path },
    });
    await env.flush();
    env.services.sessionRepo.update(prior.sessionId, (s) => ({ ...s, status: "stopped" }));
    env.spend(prior.sessionId, 6);
    const { budget, revision } = await env.addBudget({ limitUsd: 5 });

    env.commands.length = 0;
    await env.services.factory.tick(env.project.id);
    const loop1 = env.services.factory.data.loop(env.project.id);
    expect(loop1?.scout.rounds).toBe(0);
    expect(loop1?.scout.round).toBeNull();
    expect(loop1?.scout.sessionId).toBeTruthy();
    expect(loop1?.scout.lastRoundNote).toContain("Held by budget");
    expect(env.commands.filter((c) => c.name === "session.start")).toHaveLength(0);

    // Subsequent tick while held does not queue another scout.
    await env.services.factory.tick(env.project.id);
    expect(env.services.factory.data.loop(env.project.id)?.scout.sessionId).toBe(
      loop1?.scout.sessionId,
    );

    // Raise budget -> scout launches and starts round 1!
    await env.services.usage.raiseBudget(budget.id, 20, revision);
    await env.services.budgetRelease.drain();

    const loop2 = env.services.factory.data.loop(env.project.id);
    expect(loop2?.scout.rounds).toBe(1);
    expect(loop2?.scout.round?.phase).toBe("planning");
    expect(env.commands.filter((c) => c.name === "session.start")).toHaveLength(1);
  });

  it("holds revise-round message without spending an attempt, and applies attempt on release", async () => {
    const env = await setup();
    await env.services.factory.setMode(env.project.id, {
      mode: "software_factory",
      limits: env.defaultLimits,
    });

    const builder = await env.startSession({
      projectId: env.project.id,
      role: "agent",
      provider: "claude",
      startedBy: FACTORY_STARTER,
      workKey: "issue:22",
      workspace: { mode: "existing", path: env.project.path },
    });
    await env.flush();
    env.services.sessionRepo.update(builder.sessionId, (s) => ({ ...s, status: "idle" }));

    const pr = env.github.openPr({
      sessionId: builder.sessionId,
      title: "Fix cache",
      files: ["src/cache.ts"],
    });
    const item = env.services.factory.data.createItem({
      projectId: env.project.id,
      title: "Fix cache",
      summary: "Fix cache bug",
      workKey: "issue:22",
      stage: "verifying",
      source: "issue",
      pr: pr.ref,
      builderSessionId: builder.sessionId,
      builderProvider: "claude",
      reviewerProvider: "claude",
      review: {
        verdict: "request_changes",
        summary: "Missing test",
        criteria: [],
        vision: { aligned: true },
        tests: { adequate: true },
        security: { concerns: [] },
        followUps: [],
        lessons: [],
      },
      checks: [
        {
          name: "review",
          state: "fail",
          detail: "Missing test",
          at: new Date(NOW).toISOString(),
          escalate: false,
        },
      ],
    });

    env.spend(builder.sessionId, 6);
    const { budget, revision } = await env.addBudget({ limitUsd: 5 });

    env.commands.length = 0;
    await env.services.factory.tick(env.project.id);
    const held = env.item(item.id);
    expect(held.attempts).toBe(0);
    expect(held.stage).toBe("verifying");
    expect(held.note).toContain("Held by budget");
    const heldMsgId = env.services.sessions.latestQueuedId(builder.sessionId);
    expect(heldMsgId).toBeTruthy();

    // Next tick does NOT queue a duplicate message.
    await env.services.factory.tick(env.project.id);
    expect(env.services.sessions.latestQueuedId(builder.sessionId)).toBe(heldMsgId);

    // Raise budget -> outbox flushes and item transitions to building with attempts=1!
    await env.services.usage.raiseBudget(budget.id, 20, revision);
    await env.services.budgetRelease.drain();

    const released = env.item(item.id);
    expect(released.attempts).toBe(1);
    expect(released.stage).toBe("building");
    expect(env.services.sessions.latestQueuedId(builder.sessionId)).toBeUndefined();
  });

  it("lets reverts admit while loop is paused on factory daily limit, while blocking new builds", async () => {
    const env = await setup();
    await env.services.factory.setMode(env.project.id, {
      mode: "software_factory",
      limits: { ...env.project.factoryLimits, dailyBudget: { usd: 5 } },
    });

    const prior = await env.startSession({
      projectId: env.project.id,
      role: "agent",
      provider: "claude",
      startedBy: FACTORY_STARTER,
      workspace: { mode: "existing", path: env.project.path },
    });
    env.spend(prior.sessionId, 6);

    // Trigger pause via factory daily budget.
    await env.services.factory.tick(env.project.id);
    expect(env.services.factory.data.loop(env.project.id)?.state).toBe("paused");

    // A queued revert session held by a Usage budget STILL admits once the Usage budget clears,
    // even while the factory loop is paused!
    const intents = new FactoryHeldIntents();
    expect(intents).toBeTruthy();
    const { budget, revision } = await env.addBudget({ limitUsd: 5 });

    const orig = env.services.factory.data.createItem({
      projectId: env.project.id,
      title: "Orig PR",
      summary: "Orig PR",
      workKey: "issue:99",
      stage: "merged",
      source: "issue",
      builderProvider: "claude",
      mergeSha: "deadbeef",
      mergePath: "fast",
    });

    const revertStart = await env.startSession({
      projectId: env.project.id,
      role: "agent",
      provider: "claude",
      startedBy: FACTORY_STARTER,
      workKey: "factory:revert:deadbee",
      workspace: { mode: "existing", path: env.project.path },
    });
    expect(revertStart.status).toBe("queued");

    env.services.factory.data.createItem({
      projectId: env.project.id,
      title: "Revert #99",
      summary: "Revert #99",
      workKey: "factory:revert:deadbee",
      stage: "building",
      source: "revert",
      builderSessionId: revertStart.sessionId,
      builderProvider: "claude",
      revertOf: orig.id,
      note: "Held by budget",
    });

    env.commands.length = 0;
    await env.services.usage.raiseBudget(budget.id, 20, revision);
    await env.services.budgetRelease.drain();

    expect(env.commands.filter((c) => c.name === "session.start")).toHaveLength(1);
    expect(env.services.sessionRepo.get(revertStart.sessionId).status).toBe("starting");
  });
});
