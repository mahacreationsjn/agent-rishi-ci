import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentEventToNewEvent,
  CheckRunData,
  type Connection,
  CreateAutomationRequest,
  checkRunItemId,
  Project,
  ProviderInfo,
  type RunnerCommand,
  type Session,
  type Usage,
  type UsageBudget,
  type UserInput,
} from "@agent-rishi/contracts";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { rowToInbox } from "../src/db/rows";
import { inboxItems } from "../src/db/schema";
import { EventStore } from "../src/events/store";
import { ensureHome } from "../src/paths";
import { RunnerCommandError } from "../src/runner/client";
import { createServices } from "../src/services/container";
import { retryRunFailed } from "../src/services/inbox-retry";
import { RoutingService } from "../src/services/models/routing";
import type { RunnerPort } from "../src/services/runner-port";
import { MemorySecretStore } from "../src/services/secrets";
import { Outbox } from "../src/services/sessions/outbox";
import { reconcileOperation, recordDispatched } from "../src/services/sessions/reconcile";
import { VaultService } from "../src/services/vault/vault-service";
import { SettingsStore } from "../src/settings-store";
import { FakeFactoryGithub } from "./support/fake-factory-github";
import { removeTree } from "./support/remove-tree";

/** F10b1b: held work, dispatch gate, operation ids, reconciliation, routing and release. */

const NOW = Date.parse("2026-11-07T15:00:00.000Z");
const TODAY = "2026-11-07";

const baseCapabilities = {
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
};

const providers: ProviderInfo[] = [
  ProviderInfo.parse({
    id: "claude",
    displayName: "Claude Code",
    models: [{ id: "claude-sonnet-5-5", label: "Sonnet", isDefault: true }],
    capabilities: baseCapabilities,
  }),
  ProviderInfo.parse({
    id: "codex",
    displayName: "Codex",
    models: [{ id: "gpt-6", label: "GPT-6", isDefault: true }],
    capabilities: { ...baseCapabilities, planMode: false },
  }),
];

const budget = (extra: Partial<UsageBudget> = {}): UsageBudget => ({
  id: "b1",
  projectId: null,
  period: "daily",
  limitUsd: 5,
  warnAtPercent: 80,
  enabled: true,
  role: null,
  connection: null,
  perRun: false,
  stop: true,
  ...extra,
});

function createScriptedRunner() {
  const calls: RunnerCommand[] = [];
  const sentTexts: string[] = [];
  let connected = true;
  let instanceId = "runner-inst-1";
  const hosted = new Set<string>();
  let customHandler: ((cmd: RunnerCommand) => Promise<unknown> | unknown) | undefined;

  const port = {
    isConnected: () => connected,
    waitForConnection: async () => connected,
    instanceId: () => instanceId,
    runnerId: () => null,
    apiConnections: () => true,
    mcpProxyUrl: () => null,
    providers: () => providers,
    request: vi.fn(async (cmd: RunnerCommand) => {
      calls.push(cmd);
      if (customHandler) {
        const res = await customHandler(cmd);
        if (res !== undefined) return res;
      }
      if (cmd.name === "runner.status") {
        return {
          runnerVersion: "test",
          runnerInstanceId: instanceId,
          providers,
          sessions: [...hosted].map((sessionId) => ({
            sessionId,
            providerId: "claude",
            running: false,
            waiting: false,
          })),
        };
      }
      if (cmd.name === "workspace.prepare") {
        const repoPath = cmd.repoPath ?? dir;
        const sid = cmd.sessionId ?? "ws";
        return {
          cwd: repoPath,
          worktreePath: join(repoPath, ".wt", sid),
          branch: `work/${sid.slice(0, 6)}`,
          baseBranch: "main",
          fallback: null,
          setupNote: null,
          ranSetup: false,
        };
      }
      if (cmd.name === "session.start") {
        hosted.add(cmd.sessionId);
        if (cmd.input?.text) sentTexts.push(cmd.input.text);
        return { resumeToken: `rt-${cmd.sessionId}` };
      }
      if (cmd.name === "session.send") {
        if (!hosted.has(cmd.sessionId)) {
          throw new RunnerCommandError("unknown_session", "No session");
        }
        if (cmd.input?.text) sentTexts.push(cmd.input.text);
        return {};
      }
      if (cmd.name === "session.steer") return {};
      if (cmd.name === "session.compact") return {};
      if (cmd.name === "checkpoint.list") return { checkpoints: [{ index: 1 }] };
      if (cmd.name === "provider.fork") return { resumeToken: `fork-rt-${calls.length}` };
      if (cmd.name === "operation.status") return { found: false, instanceId };
      return {};
    }),
  } as unknown as RunnerPort;

  return {
    port,
    calls,
    sentTexts,
    hosted,
    setConnected: (v: boolean) => {
      connected = v;
    },
    setInstanceId: (v: string) => {
      instanceId = v;
    },
    onRequest: (fn: ((cmd: RunnerCommand) => Promise<unknown> | unknown) | undefined) => {
      customHandler = fn;
    },
  };
}

let dir: string;
let database: Database;
let store: EventStore;
let cleanupServices: ReturnType<typeof createServices> | undefined;

function setupEnv(enforceBudgets = true, clockMs = () => Date.now()) {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-budgets-hold-"));
  const paths = ensureHome(dir);
  const projectDir = join(dir, "repo");
  mkdirSync(projectDir, { recursive: true });
  database = openDatabase(paths.db);
  store = new EventStore(database.db);
  const settings = new SettingsStore(paths.settings);
  const runner = createScriptedRunner();
  const github = new FakeFactoryGithub();
  const services = createServices({
    db: database.db,
    store,
    settings,
    paths,
    runner: runner.port,
    secrets: new MemorySecretStore(),
    usage: { enforceBudgets, now: clockMs },
    factory: { github },
  });
  cleanupServices = services;
  services.lifecycle.start();
  services.usage.start();

  const project = Project.parse({
    id: "p1",
    kind: "local",
    name: "Shop",
    slug: "shop",
    path: projectDir,
    defaultBranch: "main",
    isGitRepo: true,
    defaultProvider: null,
    autonomy: "auto",
    timezone: null,
    archivedAt: null,
    createdAt: `${TODAY}T08:00:00.000Z`,
    updatedAt: `${TODAY}T08:00:00.000Z`,
  });
  store.append([{ type: "project.created", sessionId: null, payload: { project } }]);

  return {
    paths,
    project,
    settings,
    runner,
    github,
    services,
    outbox: new Outbox(database.db, store),
  };
}

function recordSpend(session: Session, turnId: string, costUsd: number) {
  const usage: Usage = {
    inputTokens: 100,
    outputTokens: 50,
    costUsd,
  };
  store.append([
    agentEventToNewEvent(session.id, { type: "turn.started", threadId: "th1", turnId }),
    agentEventToNewEvent(session.id, {
      type: "usage.updated",
      threadId: "th1",
      turnId,
      usage,
    }),
    agentEventToNewEvent(session.id, { type: "turn.completed", threadId: "th1", turnId }),
  ]);
}

function createAgentSession(
  services: ReturnType<typeof setupEnv>["services"],
  extra: Partial<Session> = {},
): Session {
  const s: Session = {
    id: extra.id ?? "s1",
    projectId: "projectId" in extra ? (extra.projectId ?? null) : "p1",
    role: extra.role ?? "agent",
    parentSessionId: null,
    startedBy: { kind: "user" },
    purpose: "Work",
    workKey: `work:${extra.id ?? "s1"}`,
    scope: { projectId: "projectId" in extra ? (extra.projectId ?? null) : "p1" },
    progress: null,
    title: "Work",
    provider: extra.provider ?? "claude",
    connectionId: extra.connectionId ?? null,
    model: extra.model ?? "claude-sonnet-5-5",
    effort: null,
    autonomy: "auto",
    planMode: false,
    checks: extra.checks ?? null,
    status: extra.status ?? "idle",
    cwd: join(dir, "repo"),
    worktreePath: join(dir, "repo", ".wt"),
    branch: "work/branch",
    baseBranch: "main",
    issue: null,
    pr: null,
    resumeToken: "resumeToken" in extra ? (extra.resumeToken ?? null) : "rt-s1",
    runnerId: null,
    automationRunId: null,
    rootThreadId: "th1",
    createdAt: `${TODAY}T09:00:00.000Z`,
    updatedAt: `${TODAY}T09:00:00.000Z`,
    endedAt: null,
  };
  services.sessionRepo.create(s, {
    workspaceMode: "worktree",
    workspaceFallback: null,
    forced: null,
    queuedBehind: [],
  });
  return s;
}

const textInput = (text: string): UserInput => ({ text, attachments: [], from: "user" });

afterEach(async () => {
  vi.useRealTimers();
  cleanupServices?.usage.stop();
  cleanupServices?.lifecycle.stop();
  await cleanupServices?.budgetRelease.stop();
  await new Promise((r) => setImmediate(r));
  cleanupServices = undefined;
  database?.close();
  if (dir) await removeTree(dir);
});

describe("F10b4 budget-held continuations", () => {
  function stopProject(services: ReturnType<typeof setupEnv>["services"]) {
    const seed = createAgentSession(services, { id: "f10b4-spend" });
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [budget({ id: "f10b4-stop", projectId: "p1", limitUsd: 1 })],
    });
    recordSpend(seed, "f10b4-spend-turn", 5);
    return () => services.usage.raiseBudget("f10b4-stop", 20, services.usage.settings().revision);
  }

  it("keeps one restart continuation and waits for reconnect reconciliation before handing it over", async () => {
    const { services, runner, outbox } = setupEnv();
    const release = stopProject(services);
    const session = createAgentSession(services, { id: "recovery-hold" });
    store.append([
      agentEventToNewEvent(session.id, {
        type: "turn.started",
        threadId: "th1",
        turnId: "cut-off",
      }),
    ]);
    await services.recovery.onRunnerReady();
    await services.recovery.onRunnerReady();
    expect(services.sessionRepo.get(session.id).status).toBe("interrupted");
    expect(outbox.list(session.id)).toMatchObject([
      {
        input: { continuation: { kind: "restart", turnId: "cut-off" } },
        heldBy: [{ budgetId: "f10b4-stop" }],
      },
    ]);

    const status = Promise.withResolvers<void>();
    runner.onRequest(async (cmd) => {
      if (cmd.name === "runner.status") await status.promise;
      return undefined;
    });
    const reconnect = services.recovery.onRunnerReady();
    release();
    await services.budgetRelease.drain();
    expect(runner.sentTexts).toEqual([]);
    status.resolve();
    await reconnect;
    await services.budgetRelease.drain();
    expect(runner.sentTexts).toEqual([
      "You were interrupted by an Agent Rishi restart; continue where you left off.",
    ]);
    expect(outbox.list(session.id)).toEqual([]);
  });

  it("deduplicates the timed retry and Inbox retry and resolves the item on acceptance", async () => {
    const { services, runner, outbox } = setupEnv();
    const release = stopProject(services);
    const session = createAgentSession(services, { id: "retry-hold" });
    runner.hosted.add(session.id);
    store.append([
      agentEventToNewEvent(session.id, {
        type: "turn.started",
        threadId: "th1",
        turnId: "needs-retry",
      }),
      agentEventToNewEvent(session.id, {
        type: "turn.failed",
        threadId: "th1",
        turnId: "needs-retry",
        error: {
          message: "Usage limit",
          kind: "usage_limit",
          retryAt: new Date(NOW - 120_000).toISOString(),
        },
      }),
    ]);
    const item = services.inbox.raiseRunFailed(session, "needs-retry", "Usage limit");
    services.autoRetry.start();
    try {
      await vi.waitFor(() => expect(outbox.list(session.id)).toHaveLength(1));
      const retry = () =>
        retryRunFailed(
          {
            inbox: services.inbox,
            repo: services.sessionRepo,
            sessions: services.sessions,
            runnable: () => ({
              runnable: true,
              reason: null,
              until: null,
              detail: null,
              fix: null,
              message: null,
            }),
          },
          item.id,
        );
      await Promise.all([retry(), retry(), services.recovery.onRunnerReady()]);
      expect(outbox.list(session.id)).toMatchObject([
        {
          input: {
            continuation: { kind: "retry", turnId: "needs-retry", itemId: item.id, manual: true },
          },
        },
      ]);
      expect(services.inbox.get(item.id)).toMatchObject({
        status: "open",
        attempts: item.attempts,
      });
      expect(runner.sentTexts).toEqual([]);

      release();
      await services.budgetRelease.drain();
      expect(runner.sentTexts).toHaveLength(1);
      expect(services.inbox.get(item.id)).toMatchObject({ status: "resolved" });
    } finally {
      services.autoRetry.stop();
    }
  });

  it("keeps the Inbox open when a retried turn fails before its delivery acknowledgement", async () => {
    const { services, runner } = setupEnv();
    const session = createAgentSession(services, { id: "retry-fails-fast", status: "failed" });
    runner.hosted.add(session.id);
    const item = services.inbox.raiseRunFailed(session, "initial", "Initial failure");
    runner.onRequest((cmd) => {
      if (cmd.name === "session.send")
        services.inbox.raiseRunFailed(session, "next", "Retry failed");
      return undefined;
    });
    await services.sessions.retryContinuation(session.id, textInput("Retry"), undefined, item.id);
    expect(services.inbox.get(item.id)).toMatchObject({
      status: "open",
      body: "Retry failed",
      attempts: 2,
    });
  });

  it.each([false, true])(
    "runs checks during a stop with held owner message = %s",
    async (ownerQueued) => {
      const { services, runner, outbox } = setupEnv();
      const release = stopProject(services);
      const session = createAgentSession(services, {
        id: "checks-hold",
        checks: { commands: [{ command: "pnpm test" }], untilPass: true, maxRounds: 1 },
      });
      runner.hosted.add(session.id);
      runner.onRequest((cmd) =>
        cmd.name === "check.run"
          ? { exitCode: 1, timedOut: false, cancelled: false, durationMs: 0, output: "Failed spec" }
          : undefined,
      );
      services.checksLoop.start();
      try {
        if (ownerQueued) {
          await services.sessions.send(session.id, {
            input: textInput("Owner's follow-up"),
            whenBusy: "queue",
          });
        }
        recordSpend(session, "checked", 0);
        const card = () => {
          const item = services.sessionRepo
            .rootItems(session, ["notice"])
            .find((entry) => entry.id === checkRunItemId("checked"));
          return item?.kind === "notice" ? CheckRunData.parse(item.data) : undefined;
        };
        await vi.waitFor(() => expect(card()?.outcome).toBe(ownerQueued ? "superseded" : "held"));
        expect(runner.calls.filter((cmd) => cmd.name === "check.run")).toHaveLength(1);
        expect(services.sessionRepo.get(session.id).checks?.round ?? 0).toBe(0);
        expect(runner.sentTexts).toEqual([]);
        expect(outbox.list(session.id)).toHaveLength(1);
        release();
        await services.budgetRelease.drain();
        expect(runner.sentTexts).toHaveLength(1);
        if (ownerQueued) {
          expect(runner.sentTexts).toEqual(["Owner's follow-up"]);
          expect(card()?.outcome).toBe("superseded");
        } else {
          expect(runner.sentTexts[0]).toContain("Failed spec");
          expect(card()?.outcome).toBe("continuing");
          expect(services.sessionRepo.get(session.id).checks?.round).toBe(1);
        }
      } finally {
        services.checksLoop.stop();
      }
    },
  );

  it("commits a late answer and its held message together while a native response goes through", async () => {
    const { services, runner, outbox } = setupEnv();
    const release = stopProject(services);
    const session = createAgentSession(services, { id: "deferred-answer" });
    runner.hosted.add(session.id);
    store.append([
      agentEventToNewEvent(session.id, {
        type: "turn.started",
        threadId: "th1",
        turnId: "ask-turn",
      }),
    ]);
    const signal = new AbortController();
    const pending = services.questions.ask(
      session.id,
      { threadId: "th1", turnId: "ask-turn" },
      {
        question: "Which option?",
        options: [],
        multiSelect: false,
        allowFreeText: true,
      },
      signal.signal,
    );
    signal.abort();
    const ask = await pending;
    if (ask.status !== "pending") throw new Error("expected a deferred question");
    const batches: string[][] = [];
    const unsubscribe = store.subscribe((events) =>
      batches.push(events.map((event) => event.type)),
    );
    try {
      await services.sessions.respond(session.id, {
        requestId: ask.requestId,
        response: { kind: "answer", answers: { q1: ["First"] } },
      });
      expect(batches).toContainEqual(
        expect.arrayContaining(["agent.item.completed", "message.queued"]),
      );
      expect(outbox.list(session.id)).toMatchObject([
        {
          input: { text: expect.stringContaining("A: First") },
          heldBy: [{ budgetId: "f10b4-stop" }],
        },
      ]);
      await services.sessions.respond(session.id, {
        requestId: "native-approval",
        response: { kind: "approval", decision: "allow_once" },
      });
      expect(runner.calls.some((cmd) => cmd.name === "session.respond")).toBe(true);
      expect(runner.sentTexts).toEqual([]);
      store.append([
        agentEventToNewEvent(session.id, {
          type: "turn.completed",
          threadId: "th1",
          turnId: "ask-turn",
        }),
      ]);
      release();
      await services.budgetRelease.drain();
      expect(runner.sentTexts).toEqual([expect.stringContaining("A: First")]);
    } finally {
      unsubscribe();
    }
  });
});

describe("F10b1b budget holds & release", () => {
  it("rearms a held PM relay once after Usage releases its budget", async () => {
    const { services, runner } = setupEnv(true);
    vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout"] });
    const pm = createAgentSession(services, { id: "held-pm", role: "pm", status: "idle" });
    runner.hosted.add(pm.id);
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [budget({ id: "b-pm", role: "pm", limitUsd: 1 })],
    });
    recordSpend(pm, "pm-spend", 5);

    const orchestration = services.orchestration;
    try {
      orchestration.loops.hold("p1", null, "Check the issue");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(orchestration.loops.relays.isPending("pm:p1")).toBe(true);
      expect(orchestration.notices.undelivered("pm", "p1")).toHaveLength(1);
      expect(runner.calls.filter((cmd) => cmd.name === "session.send")).toHaveLength(0);

      services.usage.raiseBudget("b-pm", 20, services.usage.settings().revision);
      await services.budgetRelease.drain();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(runner.calls.filter((cmd) => cmd.name === "session.send")).toHaveLength(1);
      expect(orchestration.loops.relays.isPending("pm:p1")).toBe(false);
    } finally {
      orchestration.stop();
    }
  });

  it("queues messages durably against a held first PM start", async () => {
    const { services, runner, outbox } = setupEnv(true);
    const seed = createAgentSession(services, { id: "project-spend", provider: "claude" });
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [budget({ id: "b-project", projectId: "p1", limitUsd: 1 })],
    });
    recordSpend(seed, "project-spend", 5);

    const send = (text: string) => services.orchestration.sendToRole("pm", "p1", textInput(text));
    const first = await send("First");
    expect(first).toMatchObject({ status: "queued", heldBy: [{ budgetId: "b-project" }] });
    expect(await send("Second")).toMatchObject({ status: "queued", sessionId: first.sessionId });
    expect(services.sessionRepo.queuedWithMeta().map(({ session }) => session.id)).toEqual([
      first.sessionId,
    ]);
    expect(outbox.list(first.sessionId).map((message) => message.input.text)).toEqual([
      "First",
      "Second",
    ]);
    expect(runner.sentTexts).toEqual([]);

    services.usage.raiseBudget("b-project", 20, services.usage.settings().revision);
    await services.budgetRelease.drain();
    await Promise.all([...services.sessions.launching.values()]);
    await services.budgetRelease.drain();
    expect(runner.sentTexts).toEqual(["First"]);

    services.sessionRepo.update(first.sessionId, (session) => ({ ...session, status: "idle" }));
    await services.budgetRelease.drain();
    expect(runner.sentTexts).toEqual(["First", "Second"]);
    expect(outbox.list(first.sessionId)).toEqual([]);
  });

  it("reports a hold reached while opening the first PM session before waiting for a reply", async () => {
    const { services, runner, outbox } = setupEnv(true);
    const seed = createAgentSession(services, { id: "opening-pm-spend", provider: "claude" });
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [budget({ id: "pm-opening", projectId: "p1", limitUsd: 1 })],
    });
    vi.spyOn(runner.port, "waitForConnection").mockImplementationOnce(async () => {
      recordSpend(seed, "pm-opening-spend", 5);
      return true;
    });

    const response = await services.orchestration.askPm("p1", "How is the project?", {
      origin: { caller: "mcp", sessionId: null },
      timeoutMs: 60_000,
    });

    expect(response).toMatchObject({ status: "budget_held" });
    if (response.status !== "budget_held") throw new Error("expected a held ask");
    expect(outbox.peek(response.pmSessionId)).toMatchObject({
      heldBy: [{ budgetId: "pm-opening" }],
      input: { text: expect.stringContaining("How is the project?") },
    });
    expect(runner.calls.some((cmd) => cmd.name === "session.start")).toBe(false);
  });

  it("reports a held PM status probe immediately and keeps only one queued ask", async () => {
    const { services, runner, outbox } = setupEnv(true);
    const pm = createAgentSession(services, { id: "held-ask-pm", role: "pm", status: "running" });
    runner.hosted.add(pm.id);
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [budget({ id: "b-pm-ask", role: "pm", limitUsd: 1 })],
    });
    recordSpend(pm, "pm-ask-spend", 5);
    services.sessionRepo.update(pm.id, (session) => ({ ...session, status: "running" }));
    const ask = () =>
      services.orchestration.askPm("p1", "What is the status?", {
        origin: { caller: "mcp", sessionId: null },
        statusProbe: true,
        timeoutMs: 60_000,
      });
    expect(await ask()).toMatchObject({ status: "budget_held", pmSessionId: pm.id });
    expect(await ask()).toEqual({ status: "pending", pmSessionId: pm.id });
    expect(outbox.list(pm.id)).toHaveLength(1);
    expect(outbox.peek(pm.id)?.input.text).toMatch(/Status probe .*\(ask [0-9a-f]{8}\)/);
    expect(runner.sentTexts).toEqual([]);
  });

  it("checks Usage before stopping a PM for Start fresh", async () => {
    const { services, runner, outbox } = setupEnv(true);
    const pm = createAgentSession(services, { id: "fresh-pm", role: "pm", status: "idle" });
    runner.hosted.add(pm.id);
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [budget({ id: "b-pm-fresh", role: "pm", limitUsd: 1 })],
    });
    recordSpend(pm, "fresh-pm-spend", 5);

    await expect(services.orchestration.roles.startFresh("pm", "p1", pm.id)).rejects.toMatchObject({
      code: "budget_held",
    });
    expect(services.orchestration.roles.find("pm", "p1")?.id).toBe(pm.id);
    expect(services.sessionRepo.get(pm.id).archivedAt ?? null).toBeNull();
    expect(runner.calls.some((cmd) => cmd.name === "session.stop")).toBe(false);
    expect(services.sessionRepo.find(pm.id)?.startMeta?.roleReplacement).toMatchObject({
      plan: { why: "fresh" },
    });

    const message = await services.orchestration.sendToRole("pm", "p1", textInput("Follow up"));
    expect(message).toMatchObject({
      status: "queued",
      sessionId: pm.id,
      heldBy: expect.any(Array),
    });
    expect(outbox.list(pm.id)).toHaveLength(1);
    expect(runner.sentTexts).toEqual([]);

    services.usage.raiseBudget("b-pm-fresh", 20, services.usage.settings().revision);
    await services.budgetRelease.drain();
    await Promise.all([...services.sessions.launching.values()]);
    expect(services.orchestration.roles.find("pm", "p1")?.id).not.toBe(pm.id);
    expect(services.sessionRepo.find(pm.id)?.startMeta?.roleReplacement).toBeNull();
    expect(runner.calls.filter((cmd) => cmd.name === "session.stop")).toHaveLength(1);
    await services.budgetRelease.drain();
    expect(outbox.list(pm.id)).toEqual([]);
    expect(runner.sentTexts).toEqual(["Follow up"]);
  });

  it("keeps a held automation occurrence across restart and releases the same session once", async () => {
    const { services, runner, settings, project, paths } = setupEnv(true);
    settings.update({ automations: { enabled: true } });
    const automation = services.automations.definitions.create(
      CreateAutomationRequest.parse({
        projectId: project.id,
        enabled: true,
        name: "Audit",
        trigger: { type: "cron", expression: "0 * * * *" },
        action: { type: "start_session", prompt: "Audit the project" },
      }),
    );
    const seed = createAgentSession(services, { id: "automation-spend", provider: "claude" });
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [budget({ id: "run-stop", projectId: project.id, limitUsd: 1 })],
    });
    recordSpend(seed, "run-spend", 5);
    const fire = () =>
      services.automations.executor.fire({
        automation,
        project,
        triggeredBy: "cron",
        timezone: "UTC",
        vars: {},
        autonomy: undefined,
        occurrence: "cron:2026-11-07T15:00:00.000Z",
      });
    const held = await fire();
    if (held.status !== "held" || !held.sessionId) throw new Error("expected a held start");
    expect(await fire()).toMatchObject({ status: "held", run: { id: held.run.id } });
    expect(services.automations.runs.activeCount(automation.id, project.id)).toBe(1);
    expect(services.automations.runs.countToday(automation.id, project.id, new Date(), "UTC")).toBe(
      1,
    );
    expect(runner.sentTexts).toEqual([]);

    services.usage.stop();
    services.lifecycle.stop();
    await services.budgetRelease.stop();
    await new Promise((resolve) => setImmediate(resolve));
    database.close();
    database = openDatabase(paths.db);
    store = new EventStore(database.db);
    const restarted = createServices({
      db: database.db,
      store,
      settings: new SettingsStore(paths.settings),
      paths,
      runner: runner.port,
      secrets: new MemorySecretStore(),
      usage: { enforceBudgets: true },
    });
    cleanupServices = restarted;
    restarted.lifecycle.start();
    restarted.usage.start();
    restarted.usage.raiseBudget("run-stop", 20, restarted.usage.settings().revision);
    await restarted.budgetRelease.drain();

    expect(restarted.automations.runs.get(held.run.id)).toMatchObject({
      status: "running",
      sessionId: held.sessionId,
      intent: null,
    });
    expect(runner.calls.filter((cmd) => cmd.name === "session.start")).toHaveLength(1);
    expect(runner.sentTexts).toHaveLength(1);
    expect(runner.sentTexts[0]).toContain("Audit the project");
  });

  it("waits for a held Join to be sent and cancels a disabled PM-message run", async () => {
    const { services, runner, settings, project } = setupEnv(true);
    settings.update({ automations: { enabled: true } });
    const create = (name: string, action: unknown, workKey?: string) =>
      services.automations.definitions.create(
        CreateAutomationRequest.parse({
          projectId: project.id,
          enabled: true,
          name,
          workKey,
          action,
          trigger: { type: "cron", expression: "0 * * * *" },
        }),
      );
    const target = createAgentSession(services, { id: "join-target", status: "running" });
    runner.hosted.add(target.id);
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [budget({ id: "join-stop", projectId: project.id, limitUsd: 1 })],
    });
    recordSpend(target, "join-spend", 5);
    services.sessionRepo.update(target.id, (session) => ({ ...session, status: "running" }));

    const automation = create(
      "Join",
      { type: "start_session", prompt: "Join payload" },
      target.workKey,
    );
    const joined = await services.automations.run(automation.id, {
      projectId: project.id,
      conflict: { resolution: "join", sessionId: target.id },
    });
    if (joined.status !== "held") throw new Error("expected a held Join");
    expect(services.queue.list(target.id)[0]?.id).toBe(joined.run.id);
    expect(runner.sentTexts).toEqual([]);

    const notify = create("PM reminder", { type: "message_pm", message: "PM payload" });
    const waiting = await services.automations.run(notify.id, { projectId: project.id });
    if (waiting.status !== "held" || !waiting.sessionId)
      throw new Error("expected a held PM message");
    services.automations.definitions.setEnabled(notify.id, false);
    services.usage.raiseBudget("join-stop", 20, services.usage.settings().revision);
    await services.budgetRelease.drain();
    expect(services.automations.runs.get(waiting.run.id).status).toBe("cancelled");
    expect(services.queue.list(waiting.sessionId)).toEqual([]);
    expect(services.automations.runs.get(joined.run.id).status).not.toBe("completed");

    services.sessionRepo.update(target.id, (session) => ({ ...session, status: "idle" }));
    await services.budgetRelease.drain();
    expect(services.automations.runs.get(joined.run.id)).toMatchObject({
      status: "completed",
      intent: null,
    });
    expect(runner.sentTexts).toHaveLength(1);
    expect(runner.sentTexts[0]).toContain("Join payload");
  });

  it("replays a journaled role queue once after restart", async () => {
    const { services, runner, paths, outbox } = setupEnv(true);
    const old = createAgentSession(services, { id: "old-pm", role: "pm", status: "stopped" });
    outbox.push(old.id, textInput("Original queue"), "user");
    services.sessionRepo.setStartMeta(old.id, (meta) => ({
      workspaceMode: "repo_root",
      workspaceFallback: null,
      queuedBehind: [],
      forced: null,
      ...meta,
      roleReplacement: {
        phase: "retiring",
        replayId: "6dd8c52e-e6b4-4a80-8be1-7fa06c37ee53",
        always: true,
        plan: { why: "limit", first: { input: textInput("Replay first"), from: "user" } },
      },
    }));
    services.sessionRepo.update(old.id, (session) => ({
      ...session,
      archivedAt: new Date().toISOString(),
    }));
    const next = createAgentSession(services, { id: "replacement-pm", role: "pm" });
    services.sessionRepo.setStartMeta(next.id, (meta) => ({
      workspaceMode: "repo_root",
      workspaceFallback: null,
      queuedBehind: [],
      forced: null,
      ...meta,
      rolePredecessorId: old.id,
    }));
    runner.hosted.add(next.id);

    services.usage.stop();
    services.lifecycle.stop();
    await services.budgetRelease.stop();
    await new Promise((resolve) => setImmediate(resolve));
    database.close();
    database = openDatabase(paths.db);
    store = new EventStore(database.db);
    const restarted = createServices({
      db: database.db,
      store,
      settings: new SettingsStore(paths.settings),
      paths,
      runner: runner.port,
      secrets: new MemorySecretStore(),
      usage: { enforceBudgets: true },
    });
    cleanupServices = restarted;
    restarted.lifecycle.start();
    restarted.usage.start();
    await restarted.budgetRelease.drain();
    expect(restarted.orchestration.roles.find("pm", "p1")?.id).toBe(next.id);
    expect(restarted.sessionRepo.find(old.id)?.startMeta?.roleReplacement).toBeNull();
    expect(restarted.queue.list(old.id)).toEqual([]);
    expect(runner.sentTexts).toEqual(["Replay first"]);

    restarted.sessionRepo.update(next.id, (session) => ({ ...session, status: "idle" }));
    await restarted.budgetRelease.drain();
    expect(runner.sentTexts).toEqual(["Replay first", "Original queue"]);
  });

  it("recovers the other roles' moves when one fails", async () => {
    const { services } = setupEnv(true);
    const retiring = (id: string, role: "pm" | "orchestrator") => {
      const session = createAgentSession(services, { id, role, status: "stopped" });
      if (role === "orchestrator")
        services.sessionRepo.update(id, (s) => ({ ...s, projectId: null }));
      services.sessionRepo.setStartMeta(id, (meta) => ({
        workspaceMode: "repo_root",
        workspaceFallback: null,
        queuedBehind: [],
        forced: null,
        ...meta,
        roleReplacement: { phase: "retiring", always: false, plan: { why: "moved" } },
      }));
      return session;
    };
    const pm = retiring("broken-pm", "pm");
    const main = retiring("main", "orchestrator");
    const successor = services.sessionRepo.roleSuccessor.bind(services.sessionRepo);
    vi.spyOn(services.sessionRepo, "roleSuccessor").mockImplementation((id) => {
      if (id === pm.id) throw new Error("the runner didn't answer");
      return successor(id);
    });
    await services.orchestration.roles.releaseHeldReplacements();
    const phase = (id: string) =>
      services.sessionRepo.find(id)?.startMeta?.roleReplacement?.phase ?? null;
    expect(phase(pm.id)).toBe("retiring");
    expect(phase(main.id)).toBeNull();
  });

  /** An issue by `dev` whose automatic start a budget holds. */
  async function heldTriageStart(trustedAuthors: string[]) {
    const { services, runner, settings, project, github } = setupEnv(true);
    settings.update({ automations: { enabled: true } });
    const repoProject = Project.parse({
      ...project,
      kind: "github",
      autonomyMode: "assisted",
      github: {
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://github.com/acme/widgets.git",
        defaultBranch: "main",
      },
      factoryLimits: { trustedAuthors },
    });
    store.append([{ type: "project.updated", sessionId: null, payload: { project: repoProject } }]);
    services.automations.definitions.create(
      CreateAutomationRequest.parse({
        projectId: project.id,
        enabled: true,
        name: "Trusted intake",
        trigger: { type: "event", event: "issue.opened" },
        action: { type: "triage", policy: { autoStart: true, provider: "claude" } },
      }),
    );
    const issue = github.openIssue({
      projectId: project.id,
      title: "Add pagination",
      author: "dev",
    });
    github.associations.set(issue.number, "collaborator");
    store.append([
      { type: "issue.updated", sessionId: null, payload: { issue, changes: ["imported"] } },
    ]);
    const seed = createAgentSession(services, { id: "triage-spend" });
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [budget({ id: "triage-stop", projectId: project.id, limitUsd: 1 })],
    });
    recordSpend(seed, "triage-spend", 5);

    const report = {
      decision: "ready" as const,
      issueNumber: issue.number,
      summary: "Add pagination",
    };
    const first = await services.automations.triage.report(repoProject, report);
    if (first.status !== "started" || first.start.status !== "queued")
      throw new Error("expected a held triage start");
    const { sessionId } = first.start;
    return { services, runner, project, github, repoProject, issue, report, first, sessionId };
  }

  it("links a held trusted triage start to its issue item", async () => {
    const { services, runner, project, repoProject, issue, report, first, sessionId } =
      await heldTriageStart(["dev"]);
    expect(await services.automations.triage.report(repoProject, report)).toEqual(first);
    expect(services.inbox.find(`triage:${project.id}:${issue.number}`)?.sessionId).toBe(sessionId);
    expect(runner.sentTexts).toEqual([]);
    services.usage.raiseBudget("triage-stop", 20, services.usage.settings().revision);
    await services.budgetRelease.drain();
    expect(runner.calls.filter((cmd) => cmd.name === "session.start")).toHaveLength(1);
    expect(services.sessionRepo.get(sessionId).status).toBe("running");
  });

  it("keeps a held triage start waiting while GitHub can't confirm its author", async () => {
    const { services, github, sessionId } = await heldTriageStart([]);
    const outage = vi.spyOn(github, "issueAuthor").mockRejectedValue(new Error("502"));
    services.usage.raiseBudget("triage-stop", 20, services.usage.settings().revision);
    await services.budgetRelease.drain();
    expect(services.sessionRepo.get(sessionId).status).toBe("queued");

    outage.mockRestore();
    await services.budgetRelease.drain();
    expect(services.sessionRepo.get(sessionId).status).toBe("running");
  });

  it("stops a held triage start whose author lost access", async () => {
    const { services, github, issue, sessionId } = await heldTriageStart([]);
    github.associations.set(issue.number, "none");
    services.usage.raiseBudget("triage-stop", 20, services.usage.settings().revision);
    await services.budgetRelease.drain();
    expect(services.sessionRepo.get(sessionId).status).toBe("stopped");
  });

  it("never holds anything while enforceBudgets is off", async () => {
    const { services, runner } = setupEnv(false);
    const seed = createAgentSession(services, { id: "s0", status: "idle" });
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [budget({ limitUsd: 1 })],
    });
    recordSpend(seed, "t1", 5);

    const startRes = await services.sessions.start({
      projectId: "p1",
      role: "agent",
      provider: "claude",
      startedBy: { kind: "user" },
      purpose: "Still starts",
      workspace: { mode: "worktree" },
      input: textInput("go"),
    });
    expect(startRes.status).toBe("started");
    if (startRes.status === "started") {
      await services.sessions.launching.get(startRes.sessionId);
    }

    runner.hosted.add("s0");
    const sendRes = await services.sessions.send("s0", {
      input: textInput("hello"),
      whenBusy: "queue",
    });
    expect(sendRes).toEqual({ status: "sent" });
  });

  it("holds messages (including on stopped sessions and Send now) in place without overtaking", async () => {
    const { services, runner } = setupEnv(true);
    const s = createAgentSession(services, {
      id: "s1",
      status: "stopped",
      checks: {
        commands: [{ command: "pnpm test" }],
        untilPass: false,
        maxRounds: 3,
        round: 1,
      },
    });
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [budget({ id: "b-msg", projectId: "p1", limitUsd: 5 })],
    });
    recordSpend(s, "t1", 6);

    const first = await services.sessions.send("s1", {
      input: textInput("first msg"),
      whenBusy: "queue",
    });
    expect(first.status).toBe("queued");
    expect(first.heldBy?.[0]?.budgetId).toBe("b-msg");
    // Session keeps stopped status and does not bump checks round or call runner.
    const kept = services.sessionRepo.get("s1");
    expect(kept.status).toBe("stopped");
    expect(kept.checks?.round).toBe(1);
    expect(
      runner.calls.filter((c) => c.name === "session.send" || c.name === "session.start"),
    ).toEqual([]);

    // Sending another message queues behind the held head instead of overtaking it.
    const second = await services.sessions.send("s1", {
      input: textInput("second msg"),
      whenBusy: "queue",
    });
    expect(second.status).toBe("queued");

    // Held-work summary appears on BudgetStatus and InboxItem.budget.held.
    await new Promise((r) => setImmediate(r));
    const statuses = services.usage.budgets().budgets;
    expect(statuses[0]?.held).toEqual({ starts: 0, messages: 1, compactions: 0 });
    const openInbox = database.db
      .select()
      .from(inboxItems)
      .where(eq(inboxItems.kind, "budget_stop"))
      .all()
      .map(rowToInbox);
    expect(openInbox[0]?.budget?.held).toEqual({ starts: 0, messages: 1, compactions: 0 });

    // Running turn Send now keeps the original queued row rather than appending a duplicate.
    services.sessionRepo.update("s1", (cur) => ({ ...cur, status: "running" }));
    const queuedList = services.queue.list("s1");
    expect(queuedList).toHaveLength(2);
    const secondItem = queuedList[1];
    if (!secondItem) throw new Error("expected second queued item");
    const steerNow = await services.queue.sendNow("s1", secondItem.id);
    expect(steerNow.status).toBe("queued");
    expect(steerNow.heldBy?.[0]?.budgetId).toBe("b-msg");
    expect(services.queue.list("s1")).toHaveLength(2);
    expect(services.queue.list("s1")[1]?.heldBy?.[0]?.budgetId).toBe("b-msg");

    // When settled + raised above spend, BudgetRelease flushes first msg, then after turn ends, second msg.
    services.sessionRepo.update("s1", (cur) => ({ ...cur, status: "stopped" }));
    const rev = services.usage.settings().revision;
    services.usage.raiseBudget("b-msg", 20, rev);
    await services.budgetRelease.drain();
    // Simulate turn 1 finishing so the second queued message flushes behind it.
    services.sessionRepo.update("s1", (cur) => ({ ...cur, status: "idle" }));
    await services.budgetRelease.drain();

    expect(runner.sentTexts).toEqual(["first msg", "second msg"]);
    expect(services.queue.list("s1")).toHaveLength(0);
    expect(services.usage.budgets().budgets[0]?.held).toEqual({
      starts: 0,
      messages: 0,
      compactions: 0,
    });
  });

  it("holds compactions in queue order and releases them when allowed", async () => {
    const { services, runner } = setupEnv(true);
    const s = createAgentSession(services, { id: "s1", status: "idle" });
    runner.hosted.add("s1");
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [budget({ limitUsd: 2 })],
    });
    recordSpend(s, "t1", 3);

    const comp = await services.sessions.compact("s1");
    expect(comp.status).toBe("held");
    if (comp.status === "held") expect(comp.heldBy[0]?.budgetId).toBe("b1");

    const queued = services.queue.list("s1");
    expect(queued).toHaveLength(1);
    const compactItem = queued[0];
    if (!compactItem) throw new Error("expected compact item");
    expect(compactItem.kind).toBe("compact");
    expect(() => services.queue.edit("s1", compactItem.id, "edit")).toThrow();

    // Another message queues behind held compaction; second compact refuses cleanly.
    await expect(services.sessions.compact("s1")).rejects.toMatchObject({ code: "turn_running" });
    await services.sessions.send("s1", { input: textInput("after compact"), whenBusy: "queue" });
    expect(services.usage.budgets().budgets[0]?.held).toEqual({
      starts: 0,
      messages: 0,
      compactions: 1,
    });

    // Allow the rest of the period -> compaction runs first, then after settling message runs.
    await new Promise((r) => setImmediate(r));
    const item = database.db
      .select()
      .from(inboxItems)
      .where(eq(inboxItems.kind, "budget_stop"))
      .all()
      .map(rowToInbox)[0];
    if (!item) throw new Error("expected budget_stop inbox item");
    services.usage.answerBudgetStop(item, { decision: "allow" });
    await services.budgetRelease.drain();

    expect(runner.calls.some((c) => c.name === "session.compact")).toBe(true);
    expect(services.queue.list("s1").map((m) => m.input.text)).toEqual(["after compact"]);
  });

  it("parks factory messages behind an active turn and drops invalidated stage intents", async () => {
    const { services, runner } = setupEnv(true);
    const s = createAgentSession(services, { id: "factory-busy", status: "running" });
    runner.hosted.add(s.id);
    const send = (key: string) =>
      services.sessions.send(
        s.id,
        {
          input: { ...textInput(key), factoryIntent: key },
          whenBusy: "queue",
        },
        "factory",
      );
    expect(await send("item:obsolete")).toMatchObject({ awaitingFactoryAdmission: true });
    expect(await send("item:current")).toMatchObject({ awaitingFactoryAdmission: true });
    services.sessionRepo.update(s.id, (session) => ({ ...session, status: "idle" }));
    await services.budgetRelease.drain();
    expect(runner.sentTexts).toEqual([]);

    services.sessions.pruneFactoryOutbox(s.id, (intent) => intent === "item:current");
    expect(services.queue.list(s.id).map((op) => op.input.text)).toEqual(["item:current"]);
    expect(await send("item:current")).toEqual({ status: "sent" });
    expect(runner.sentTexts).toEqual(["item:current"]);
  });

  it("keeps factory compaction and follow-up in order until their owner readmits them", async () => {
    const { services, runner, paths } = setupEnv(true);
    const s = createAgentSession(services, { id: "factory-round", status: "idle" });
    runner.hosted.add(s.id);
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [budget({ limitUsd: 2 })],
    });
    recordSpend(s, "factory-round-spend", 3);
    const request = (text: string) => ({
      input: { ...textInput(text), factoryIntent: "round:2:plan" },
      whenBusy: "queue" as const,
    });

    expect(await services.sessions.compact(s.id, "round:2:compact")).toMatchObject({
      status: "held",
    });
    expect(await services.sessions.send(s.id, request("old brief"), "factory")).toMatchObject({
      status: "queued",
      heldBy: [{ budgetId: "b1" }],
    });
    expect(await services.sessions.send(s.id, request("new brief"), "factory")).toMatchObject({
      status: "queued",
      heldBy: [{ budgetId: "b1" }],
    });
    expect(services.queue.list(s.id).map((op) => op.input.text)).toEqual(["", "new brief"]);
    expect(await services.sessions.compact(s.id, "round:2:compact")).toMatchObject({
      status: "held",
    });
    expect(
      runner.calls.some((cmd) => cmd.name === "session.compact" || cmd.name === "session.send"),
    ).toBe(false);

    services.usage.stop();
    services.lifecycle.stop();
    await services.budgetRelease.stop();
    await new Promise((resolve) => setImmediate(resolve));
    database.close();
    database = openDatabase(paths.db);
    store = new EventStore(database.db);
    const restarted = createServices({
      db: database.db,
      store,
      settings: new SettingsStore(paths.settings),
      paths,
      runner: runner.port,
      secrets: new MemorySecretStore(),
      usage: { enforceBudgets: true },
    });
    cleanupServices = restarted;
    restarted.lifecycle.start();
    restarted.usage.start();
    restarted.usage.raiseBudget("b1", 20, restarted.usage.settings().revision);
    await restarted.budgetRelease.drain();

    const operations = () =>
      runner.calls.filter((cmd) => cmd.name === "session.compact" || cmd.name === "session.send");
    expect(operations()).toEqual([]);
    expect(await restarted.sessions.send(s.id, request("new brief"), "factory")).toMatchObject({
      status: "queued",
    });
    expect(operations()).toEqual([]);
    expect(await restarted.sessions.compact(s.id, "round:2:compact")).toEqual({
      status: "compacting",
    });
    restarted.sessionRepo.update(s.id, (session) => ({ ...session, status: "idle" }));
    await restarted.budgetRelease.drain();
    expect(operations().map((cmd) => cmd.name)).toEqual(["session.compact"]);

    expect(await restarted.sessions.send(s.id, request("new brief"), "factory")).toEqual({
      status: "sent",
    });
    expect(operations().map((cmd) => cmd.name)).toEqual(["session.compact", "session.send"]);
    expect(runner.sentTexts).toEqual(["new brief"]);
    expect(restarted.queue.list(s.id)).toEqual([]);
  });

  it("holds start, fork (before provider.fork), handoff, review, and keeps budget-held starts out of conflictWork", async () => {
    const { services, runner } = setupEnv(true);
    const src = createAgentSession(services, { id: "src", status: "idle", resumeToken: "rt-src" });
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [budget({ id: "b-proj", projectId: "p1", limitUsd: 3 })],
    });
    recordSpend(src, "t1", 4);

    // Normal start held by budget does not block another queued start via conflictWork.
    const sHold = await services.sessions.start({
      projectId: "p1",
      role: "agent",
      provider: "claude",
      workKey: "issue:shared-key",
      startedBy: { kind: "user" },
      purpose: "Held task",
      workspace: { mode: "worktree" },
      input: textInput("first start"),
    });
    expect(sHold.status).toBe("queued");
    if (sHold.status === "queued") expect(sHold.heldBy?.[0]?.budgetId).toBe("b-proj");
    expect(services.sessionRepo.conflictWork("p1")).toEqual([]);
    expect(services.sessionRepo.activeWork("p1").some((w) => w.heldBy?.length)).toBe(true);

    // Fork held before provider.fork never calls provider.fork yet, keeps forkRequest in pending.
    const forkRes = await services.sessions.fork("src", {});
    expect(forkRes.status).toBe("queued");
    expect(forkRes.heldBy?.[0]?.budgetId).toBe("b-proj");
    expect(runner.calls.some((c) => c.name === "provider.fork")).toBe(false);

    // Handoff and review also queue cleanly when held.
    const handoffRes = await services.sessions.handoff("src", { provider: "codex" });
    expect(handoffRes.status).toBe("queued");
    expect(handoffRes.heldBy?.[0]?.budgetId).toBe("b-proj");

    const reviewRes = await services.sessions.review("src", { provider: "codex" });
    expect(reviewRes.status).toBe("queued");
    expect(reviewRes.heldBy?.[0]?.budgetId).toBe("b-proj");

    expect(services.usage.budgets().budgets[0]?.held).toEqual({
      starts: 4,
      messages: 0,
      compactions: 0,
    });

    // Raise limit -> releases all 4 held starts in orderKey order, including deferred fork.
    const rev = services.usage.settings().revision;
    services.usage.raiseBudget("b-proj", 20, rev);
    await services.budgetRelease.drain();
    await Promise.all([...services.sessions.launching.values()]);

    expect(runner.calls.some((c) => c.name === "provider.fork")).toBe(true);
    const startedIds = runner.calls
      .filter(
        (c): c is Extract<RunnerCommand, { name: "session.start" }> => c.name === "session.start",
      )
      .map((c) => c.sessionId);
    expect(startedIds).toHaveLength(4);
    expect(startedIds[0]).toBe(sHold.status === "queued" ? sHold.sessionId : "");
  });

  it("undoes late holds after workspace preparation inside SessionLauncher and during toolKinds.run", async () => {
    const { services, runner } = setupEnv(true);
    const s = createAgentSession(services, { id: "s1", status: "idle" });
    runner.hosted.add("s1");
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [budget({ id: "b-late", projectId: "p1", limitUsd: 10 })],
    });

    // Late hold inside launcher during workspace.prepare: spend crosses limit before session.start.
    runner.onRequest((cmd) => {
      if (cmd.name === "workspace.prepare") {
        recordSpend(s, "late-t1", 12);
      }
      return undefined;
    });
    const startRes = await services.sessions.start({
      projectId: "p1",
      role: "agent",
      provider: "claude",
      startedBy: { kind: "user" },
      purpose: "Late start",
      workspace: { mode: "worktree" },
      input: textInput("late go"),
    });
    expect(startRes.status).toBe("started");
    if (startRes.status === "started") {
      await services.sessions.launching.get(startRes.sessionId);
      const stored = services.sessionRepo.find(startRes.sessionId);
      expect(stored?.session.status).toBe("queued");
      expect(stored?.startMeta?.pending?.heldBy?.[0]?.budgetId).toBe("b-late");
      expect(runner.calls.some((c) => c.name === "session.start")).toBe(false);
    }

    // Also test late hold inside toolKinds/applyPendingConfig on `send`: raise budget then exceed mid-deliver.
    const rev = services.usage.settings().revision;
    services.usage.raiseBudget("b-late", 20, rev);
    runner.onRequest((cmd) => {
      if (cmd.name === "session.configure") {
        recordSpend(s, "late-t2", 15);
        return {};
      }
      return undefined;
    });
    await services.sessions.update("s1", { model: "claude-opus-5-5" });
    const lateSend = await services.sessions.send("s1", {
      input: textInput("late send"),
      whenBusy: "queue",
    });
    expect(lateSend.status).toBe("queued");
    expect(lateSend.heldBy?.[0]?.budgetId).toBe("b-late");
    expect(services.sessionRepo.get("s1").status).toBe("idle");
  });

  it("skips F6c tool-call checks silently without error or failed status when budget holds the connection", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ data: [{ id: "gpt-5" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    dir = mkdtempSync(join(tmpdir(), "agent-rishi-f6c-"));
    const paths = ensureHome(dir);
    database = openDatabase(paths.db);
    store = new EventStore(database.db);
    const settings = new SettingsStore(paths.settings);
    const runner = createScriptedRunner();
    const secrets = new MemorySecretStore();
    const vault = new VaultService({
      db: database.db,
      keys: secrets,
      owner: { id: "local", name: "Owner" } as never,
      allowMemoryKey: true,
    });
    await vault.open();
    const services = createServices({
      db: database.db,
      store,
      settings,
      paths,
      runner: runner.port,
      secrets,
      vault,
      connections: { fetch: fetchMock as unknown as typeof fetch },
      usage: { enforceBudgets: true, now: () => NOW },
    });
    cleanupServices = services;
    services.usage.start();

    const key = vault.create({
      kind: "api-credential",
      name: "OpenAI key",
      provider: "openai",
      value: "sk-test-123",
    });
    const conn: Connection = await services.connections.create({
      name: "OpenAI key",
      provider: "openai",
      vaultItemId: key.id,
    });
    const s = createAgentSession(services, {
      id: "s-conn",
      provider: "codex",
      connectionId: conn.id,
      model: "gpt-5",
    });
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [budget({ id: "b-conn", connection: `connection:${conn.id}`, limitUsd: 1 })],
    });
    recordSpend(s, "t-conn", 2);

    const callsBefore = fetchMock.mock.calls.length;
    await services.connections.ensureToolCheck(conn.id, "gpt-5", {
      id: s.id,
      role: "agent",
      projectId: s.projectId,
    });
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
    expect(services.connections.get(conn.id).models[0]?.toolCheck).toBeNull();
  });

  it("reconciles lost replies via operation.status, marks uncertain after unknown restart, and wakes release on reconnect", async () => {
    const { services, runner, outbox } = setupEnv(true);
    createAgentSession(services, { id: "s1", status: "running", resumeToken: "rt-1" });
    const queued = outbox.push("s1", textInput("reconcile me"), "user", { id: "op-1" });

    // Case 1: runner kept running and receipt says succeeded -> message removed as sent.
    recordDispatched(services.sessionRepo, "s1", {
      operationId: "op-1",
      kind: "message",
      messageId: queued.id,
      runnerInstanceId: "runner-inst-1",
      dispatchedAt: new Date(NOW).toISOString(),
      turnsBefore: 0,
      previousStatus: "idle",
    });
    runner.onRequest((cmd) => {
      if (cmd.name === "operation.status") {
        return { found: true, instanceId: "runner-inst-1", state: "succeeded" };
      }
      return undefined;
    });
    const resOk = await reconcileOperation(
      { repo: services.sessionRepo, outbox },
      "s1",
      runner.port,
    );
    expect(resOk).toEqual({ resolved: true, outcome: "succeeded", resumeToken: undefined });
    expect(outbox.get("s1", queued.id)).toBeUndefined();

    // Case 2: runner restarted (different instanceId), no turn started -> marked uncertain & never re-sent.
    const queued2 = outbox.push("s1", textInput("maybe ran"), "user", { id: "op-2" });
    services.sessionRepo.update("s1", (cur) => ({ ...cur, status: "running" }));
    recordDispatched(services.sessionRepo, "s1", {
      operationId: "op-2",
      kind: "message",
      messageId: queued2.id,
      runnerInstanceId: "runner-inst-old",
      dispatchedAt: new Date(NOW).toISOString(),
      turnsBefore: 0,
      previousStatus: "idle",
    });
    runner.onRequest((cmd) => {
      if (cmd.name === "operation.status") {
        return { found: false, instanceId: "runner-inst-new" };
      }
      return undefined;
    });
    runner.hosted.add("s1");
    await services.recovery.onRunnerReady();

    const stillQueued = outbox.get("s1", queued2.id);
    expect(stillQueued?.uncertain).toBe(true);
    expect(services.sessionRepo.get("s1").status).toBe("idle");
    // Flush & release sweep never re-dispatch an uncertain item.
    const sendsBefore = runner.calls.filter((c) => c.name === "session.send").length;
    await services.sessions.flushOutbox("s1");
    await services.budgetRelease.drain();
    expect(runner.calls.filter((c) => c.name === "session.send").length).toBe(sendsBefore);
  });

  it("routing skips budget-stopped choices, checks project defaults, holds routable starts, and re-routes on release", async () => {
    const { services, runner, settings } = setupEnv(true);
    const seed = createAgentSession(services, {
      id: "s-route",
      provider: "claude",
      connectionId: null,
      model: null,
    });
    settings.update({
      routing: {
        agent: [
          { source: "sign-in:claude", model: null },
          { source: "sign-in:codex", model: null },
        ],
      },
    });
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [
        budget({ id: "b-claude", connection: "sign-in:claude", limitUsd: 1 }),
        budget({ id: "b-codex", connection: "sign-in:codex", limitUsd: 1 }),
      ],
    });
    recordSpend(seed, "t-claude", 5);
    // Spend on codex too so both routing choices are budget-stopped.
    const seedCodex = createAgentSession(services, {
      id: "s-codex",
      provider: "codex",
      connectionId: null,
      model: null,
    });
    recordSpend(seedCodex, "t-codex", 5);

    // Direct RoutingService unit check skips usable choices with reason "budget".
    const directRouting = new RoutingService({
      settings: () => services.settings.get(),
      providers: () => providers,
      connected: () => true,
      connections: () => [],
      refusal: () => null,
    });
    const candidates = directRouting.candidates("agent", undefined, (src) =>
      services.usage.budgetGate({
        projectId: "p1",
        role: "agent",
        connection: src,
        sessionId: null,
      }),
    );
    expect(candidates.map((c) => ("reason" in c ? c.reason : "ok"))).toEqual(["budget", "budget"]);

    // Routable start holds instead of throwing `no_route`.
    const heldStart = await services.sessions.start({
      projectId: "p1",
      role: "agent",
      startedBy: { kind: "user" },
      purpose: "Routable held start",
      workspace: { mode: "worktree" },
      input: textInput("route me later"),
    });
    expect(heldStart.status).toBe("queued");
    if (heldStart.status !== "queued") throw new Error("expected queued");
    expect(heldStart.heldBy?.map((h) => h.budgetId).sort()).toEqual(["b-claude", "b-codex"]);
    expect(
      services.sessionRepo.find(heldStart.sessionId)?.startMeta?.pending?.routable,
    ).toBeDefined();

    // Unblock only codex -> BudgetRelease re-routes onto codex and launches it!
    const rev = services.usage.settings().revision;
    services.usage.raiseBudget("b-codex", 20, rev);
    await services.budgetRelease.drain();
    await Promise.all([...services.sessions.launching.values()]);

    const launched = services.sessionRepo.get(heldStart.sessionId);
    const launchFound = services.sessionRepo.find(heldStart.sessionId);
    expect({
      provider: launched.provider,
      status: launched.status,
      pending: launchFound?.startMeta?.pending,
    }).toEqual({
      provider: "codex",
      status: "running",
      pending: null,
    });
    expect(
      runner.calls.some((c) => c.name === "session.start" && c.sessionId === launched.id),
    ).toBe(true);
  });

  it("parks a late factory hold and attaches the owner before the runner sees the start", async () => {
    const { services, runner } = setupEnv(true);
    const seed = createAgentSession(services, { id: "s-factory-late", provider: "claude" });
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [budget({ id: "b-factory-late", projectId: "p1", limitUsd: 1 })],
    });

    const request: Parameters<typeof services.sessions.start>[0] = {
      projectId: "p1",
      role: "agent",
      provider: "claude",
      startedBy: { kind: "pm", id: "factory" },
      workKey: "factory:review:late",
      workspace: { mode: "worktree" },
      input: textInput("review"),
    };
    const owner: string[] = [];
    const observed: string[][] = [];
    const start = () =>
      services.sessions.start(request, {
        factoryAdmission: true,
        beforeDispatch: (session) => owner.push(session.id),
      });
    runner.onRequest((cmd) => {
      if (cmd.name === "workspace.prepare") recordSpend(seed, "late-workspace", 5);
      if (cmd.name === "session.start") observed.push([...owner]);
      return undefined;
    });

    const held = await start();
    if (held.status !== "queued") throw new Error("expected late hold");
    expect(held.heldBy).toMatchObject([{ budgetId: "b-factory-late" }]);
    expect(owner).toEqual([]);
    services.usage.raiseBudget("b-factory-late", 20, services.usage.settings().revision);
    await services.budgetRelease.drain();
    expect(observed).toEqual([]);

    const admitted = await start();
    expect(admitted).toEqual({ status: "started", sessionId: held.sessionId });
    expect(observed).toEqual([[held.sessionId]]);
  });

  it("reuses a parked factory start after restart and launches it only through readmission", async () => {
    const { services, runner, paths } = setupEnv(true);
    const seed = createAgentSession(services, { id: "s-factory-spend", provider: "claude" });
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [budget({ id: "b-factory", projectId: "p1", limitUsd: 1 })],
    });
    recordSpend(seed, "t-factory", 5);
    const request: Parameters<typeof services.sessions.start>[0] = {
      projectId: "p1",
      role: "agent",
      provider: "claude",
      startedBy: { kind: "pm", id: "factory" },
      workKey: "factory:build:held",
      purpose: "Build the held item",
      workspace: { mode: "worktree" },
      input: textInput("initial brief"),
    };

    const admit = (req: typeof request) => services.sessions.start(req, { factoryAdmission: true });
    const first = await admit(request);
    if (first.status !== "queued") throw new Error("expected a parked factory start");
    expect(first.heldBy).toMatchObject([{ budgetId: "b-factory" }]);
    const second = await admit(request);
    expect(second).toMatchObject({ status: "queued", sessionId: first.sessionId });
    expect(services.sessionRepo.queuedWithMeta()).toHaveLength(1);

    services.usage.stop();
    services.lifecycle.stop();
    await services.budgetRelease.stop();
    await new Promise((resolve) => setImmediate(resolve));
    database.close();
    database = openDatabase(paths.db);
    store = new EventStore(database.db);
    const restarted = createServices({
      db: database.db,
      store,
      settings: new SettingsStore(paths.settings),
      paths,
      runner: runner.port,
      secrets: new MemorySecretStore(),
      usage: { enforceBudgets: true },
    });
    cleanupServices = restarted;
    restarted.lifecycle.start();
    restarted.usage.start();
    restarted.usage.raiseBudget("b-factory", 20, restarted.usage.settings().revision);
    await restarted.budgetRelease.drain();
    expect(restarted.sessionRepo.get(first.sessionId).status).toBe("queued");
    expect(runner.calls.some((cmd) => cmd.name === "session.start")).toBe(false);

    const admitted = await restarted.sessions.start(
      { ...request, input: textInput("current brief") },
      { factoryAdmission: true },
    );
    expect(admitted).toEqual({ status: "started", sessionId: first.sessionId });
    await restarted.sessions.launching.get(first.sessionId);
    expect(restarted.sessionRepo.get(first.sessionId).status).toBe("running");
    expect(runner.calls.filter((cmd) => cmd.name === "session.start")).toMatchObject([
      { sessionId: first.sessionId, input: { text: "current brief" } },
    ]);
  });

  it("reroutes an Auto start whose connection stops during workspace preparation", async () => {
    const { services, runner, settings } = setupEnv(true);
    const seed = createAgentSession(services, { id: "s-late-route", provider: "claude" });
    settings.update({
      routing: {
        agent: [
          { source: "sign-in:claude", model: null },
          { source: "sign-in:codex", model: null },
        ],
      },
    });
    services.usage.saveSettings({
      ...services.usage.settings(),
      budgets: [budget({ id: "b-late-route", connection: "sign-in:claude", limitUsd: 1 })],
    });
    runner.onRequest((cmd) => {
      if (cmd.name === "workspace.prepare") recordSpend(seed, "t-late-route", 5);
      return undefined;
    });

    const result = await services.sessions.start({
      projectId: "p1",
      role: "agent",
      startedBy: { kind: "user" },
      purpose: "Late routable start",
      workspace: { mode: "worktree" },
      input: textInput("route this work"),
    });
    if (result.status !== "started") throw new Error("expected started");
    await services.sessions.launching.get(result.sessionId);
    expect(services.sessionRepo.find(result.sessionId)?.startMeta?.pending).toMatchObject({
      heldBy: [{ budgetId: "b-late-route" }],
      routable: { role: "agent" },
    });

    runner.onRequest(() => undefined);
    await services.budgetRelease.drain();
    await services.sessions.launching.get(result.sessionId);
    expect(services.sessionRepo.get(result.sessionId)).toMatchObject({
      provider: "codex",
      status: "running",
    });
    expect(
      runner.calls.filter((c) => c.name === "session.start" && c.sessionId === result.sessionId),
    ).toHaveLength(1);
  });

  it("releases held work on midnight rollover and project unarchive", async () => {
    let clock = Date.parse("2026-11-07T23:59:59.000Z");
    const { services, runner, project } = setupEnv(true, () => clock);
    const s = createAgentSession(services, { id: "s-unarch", status: "idle" });
    runner.hosted.add("s-unarch");
    services.usage.saveSettings({
      ...services.usage.settings(),
      timezone: "UTC",
      budgets: [budget({ id: "b-daily", period: "daily", limitUsd: 2 })],
    });
    recordSpend(s, "t-day1", 4);

    const held = await services.sessions.send("s-unarch", {
      input: textInput("wait for midnight & unarchive"),
      whenBusy: "queue",
    });
    expect(held.status).toBe("queued");

    // Roll into the next day AND archive project -> still held by archived project; then unarchive -> released!
    clock = Date.parse("2026-11-08T00:00:01.000Z");
    vi.setSystemTime(clock);
    store.append([{ type: "project.archived", sessionId: null, payload: { projectId: "p1" } }]);
    await services.budgetRelease.drain();
    expect(services.queue.list("s-unarch")).toHaveLength(1);

    store.append([
      {
        type: "project.updated",
        sessionId: null,
        payload: { project: { ...project, archivedAt: null } },
      },
    ]);
    await services.budgetRelease.drain();
    expect(services.queue.list("s-unarch")).toHaveLength(0);
    expect(runner.calls.some((c) => c.name === "session.send")).toBe(true);
  });
});
