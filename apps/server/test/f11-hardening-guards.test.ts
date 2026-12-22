import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentEventToNewEvent,
  Project,
  ProviderInfo,
  type RunnerCommand,
  type UsageBudget,
} from "@agent-rishi/contracts";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db/client";
import { connections } from "../src/db/schema";
import { EventStore } from "../src/events/store";
import { ensureHome } from "../src/paths";
import { createServices } from "../src/services/container";
import { pickReviewer } from "../src/services/factory/reviewer-choice";
import type { RunnerPort } from "../src/services/runner-port";
import { MemorySecretStore } from "../src/services/secrets";
import { SettingsStore } from "../src/settings-store";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { FakeFactoryGithub } from "./support/fake-factory-github";

const NOW = Date.parse("2026-12-12T10:00:00Z");

const cleanup: Array<() => Promise<void> | void> = [];
let factoryEnv: FactoryEnv | undefined;

afterEach(async () => {
  await factoryEnv?.close();
  factoryEnv = undefined;
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.useRealTimers();
});

async function setupUsageEnv() {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  const home = mkdtempSync(join(tmpdir(), "agent-rishi-f11-step1-"));
  const paths = ensureHome(home);
  const projectDir = join(home, "repo");
  mkdirSync(projectDir, { recursive: true });
  const db = openDatabase(join(home, "agent-rishi.db"));
  const store = new EventStore(db.db);
  const settings = new SettingsStore(join(home, "settings.json"));
  const github = new FakeFactoryGithub();
  const commands: RunnerCommand[] = [];
  const baseCapabilities = {
    resume: true,
    steer: true,
    interrupt: true,
    approvals: true,
    userQuestions: true,
    subagents: true,
    compact: true,
    readOnly: true,
    planMode: false,
    fork: false,
    rollback: false,
    liveAutonomy: true,
    images: true,
    reasoningEffort: false,
    mcp: true,
    skills: true,
  };
  const providers: ProviderInfo[] = [
    ProviderInfo.parse({
      id: "opencode",
      displayName: "OpenCode",
      models: [
        { id: "gpt-5.5-mini", label: "GPT 5.5 Mini", isDefault: true },
        { id: "claude-opus-5-5", label: "Claude Opus 5.5", isDefault: false },
        { id: "glm-5.3-flash", label: "GLM 5.3 Flash", isDefault: false },
        { id: "sarvam-m", label: "Sarvam M", isDefault: false },
      ],
      capabilities: baseCapabilities,
    }),
    ProviderInfo.parse({
      id: "claude",
      displayName: "Claude Code",
      models: [{ id: "claude-sonnet-5-5", label: "Sonnet", isDefault: true }],
      capabilities: { ...baseCapabilities, planMode: true, fork: true },
    }),
  ];

  const runner: RunnerPort = {
    isConnected: () => true,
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

  const services = createServices({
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
    defaultProvider: "opencode",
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

  cleanup.push(async () => {
    await services.budgetRelease.stop();
    await services.usage.stop();
    services.lifecycle.stop();
    db.close();
    rmSync(home, { recursive: true, force: true });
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

  const addBudget = (over: Partial<UsageBudget> = {}) => {
    const res = services.usage.addBudget({
      projectId: project.id,
      period: "monthly",
      limitUsd: 9,
      warnAtPercent: 80,
      enabled: true,
      role: null,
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

  const flush = () => new Promise<void>((r) => setTimeout(r, 15));

  return { services, db: db.db, store, project, commands, spend, addBudget, flush };
}

describe("F11 Hardening & Implementation Step 1", () => {
  it("AT-6: fails closed on unpriced models before dispatch when failClosedUnpriced is enabled", async () => {
    const env = await setupUsageEnv();
    const initial = env.services.usage.settingsResponse().settings;
    env.services.usage.updateSettings({
      prices: initial.prices,
      budgets: initial.budgets,
      rateLimitWarnPercent: initial.rateLimitWarnPercent,
      timezone: initial.timezone,
      failClosedUnpriced: true,
      revision: initial.revision,
    });

    expect(env.services.usage.isModelPriced("opencode", "glm-5.3-flash")).toBe(false);

    // Starting a session with an unpriced model must hold before runner dispatch.
    const held = await env.services.sessions.start({
      projectId: env.project.id,
      role: "agent",
      provider: "opencode",
      model: "glm-5.3-flash",
      startedBy: { kind: "user" },
      workspace: { mode: "existing", path: env.project.path },
    });
    await env.flush();
    expect(held.status).toBe("queued");
    if (held.status !== "queued") throw new Error("expected queued");
    expect(held.heldBy?.[0]?.budgetId).toBe("unpriced:opencode:glm-5.3-flash");
    expect(env.commands.filter((c) => c.name === "session.start")).toHaveLength(0);

    // Configuring a ModelPrice override unblocks dispatch cleanly.
    const latest = env.services.usage.settingsResponse().settings;
    env.services.usage.updateSettings({
      prices: [
        ...latest.prices,
        {
          provider: "opencode",
          model: "glm-5.3-flash",
          inputPerMTok: 0.2,
          outputPerMTok: 0.6,
          cacheReadPerMTok: 0.05,
          cacheWritePerMTok: 0,
          asOf: "2026-12-12",
        },
      ],
      budgets: latest.budgets,
      rateLimitWarnPercent: latest.rateLimitWarnPercent,
      timezone: latest.timezone,
      failClosedUnpriced: true,
      revision: latest.revision,
    });
    expect(env.services.usage.isModelPriced("opencode", "glm-5.3-flash")).toBe(true);

    env.services.budgetRelease.wake();
    await env.services.budgetRelease.drain();
    await env.flush();
    expect(env.commands.filter((c) => c.name === "session.start")).toHaveLength(1);
  });

  it("AT-7: blocks premiumModels at escalationLimitUsd ($8) while allowing cheaper models until $9 local stop", async () => {
    const env = await setupUsageEnv();
    env.addBudget({
      limitUsd: 9,
      escalationLimitUsd: 8,
      premiumModels: ["claude-opus-5-5"],
      connection: "sign-in:opencode",
    });

    const seed = await env.services.sessions.start({
      projectId: env.project.id,
      role: "agent",
      provider: "opencode",
      model: "gpt-5.5-mini",
      startedBy: { kind: "user" },
      workspace: { mode: "existing", path: env.project.path },
    });
    await env.flush();
    if (seed.status === "conflict" || seed.status === "skipped") throw new Error("unexpected");
    env.spend(seed.sessionId, 8.25);
    env.commands.length = 0;

    // Premium model is blocked above $8.00 escalation threshold.
    const premium = await env.services.sessions.start({
      projectId: env.project.id,
      role: "agent",
      provider: "opencode",
      model: "claude-opus-5-5",
      startedBy: { kind: "user" },
      workspace: { mode: "existing", path: env.project.path },
    });
    expect(premium.status).toBe("queued");
    if (premium.status === "queued") {
      expect(premium.heldBy?.[0]?.reason).toContain("Premium escalation limit");
    }
    expect(env.commands.filter((c) => c.name === "session.start")).toHaveLength(0);

    // Non-premium model is still allowed between $8.00 and $9.00.
    const cheap = await env.services.sessions.start({
      projectId: env.project.id,
      role: "agent",
      provider: "opencode",
      model: "gpt-5.5-mini",
      startedBy: { kind: "user" },
      workspace: { mode: "existing", path: env.project.path },
    });
    await env.flush();
    expect(cheap.status).toBe("started");
    expect(env.commands.filter((c) => c.name === "session.start")).toHaveLength(1);

    // Crossing $9.00 stops even cheaper models (leaving $1.00 buffer below Zen $10).
    if (cheap.status === "started") env.spend(cheap.sessionId, 0.85);
    env.commands.length = 0;
    const blocked = await env.services.sessions.start({
      projectId: env.project.id,
      role: "agent",
      provider: "opencode",
      model: "gpt-5.5-mini",
      startedBy: { kind: "user" },
      workspace: { mode: "existing", path: env.project.path },
    });
    expect(blocked.status).toBe("queued");
    expect(env.commands.filter((c) => c.name === "session.start")).toHaveLength(0);
  });

  it("AT-11: tracks Sarvam INR + USD separately without consuming Zen USD quota", async () => {
    const env = await setupUsageEnv();
    const sarvamConn = await env.services.connections.create({
      name: "Sarvam BYOK",
      provider: "openai-compatible",
      baseUrl: "https://api.sarvam.ai/v1",
      vaultItemId: null,
    });
    env.db
      .update(connections)
      .set({ level: "verified" })
      .where(eq(connections.id, sarvamConn.id))
      .run();
    await env.services.connections.update(sarvamConn.id, { manualModels: ["sarvam-m"] });
    // Without a price a budget with Stop would hold it.
    const before = env.services.usage.settingsResponse().settings;
    env.services.usage.updateSettings({
      ...before,
      prices: [
        ...before.prices,
        {
          provider: "opencode",
          model: "sarvam-m",
          inputPerMTok: 0.1,
          outputPerMTok: 0.3,
          cacheReadPerMTok: 0,
          cacheWritePerMTok: 0,
          asOf: "2026-12-12",
        },
      ],
    });
    const { budget: zen } = env.addBudget({
      limitUsd: 9,
      connection: "sign-in:opencode",
      currency: "USD",
    });
    const { budget: sarvam } = env.addBudget({
      limitUsd: 5,
      connection: `connection:${sarvamConn.id}`,
      currency: "INR",
    });

    const sSarvam = await env.services.sessions.start({
      projectId: env.project.id,
      role: "pm",
      provider: "opencode",
      connectionId: sarvamConn.id,
      model: "sarvam-m",
      startedBy: { kind: "user" },
      workspace: { mode: "existing", path: env.project.path },
    });
    await env.flush();
    if (sSarvam.status !== "started") throw new Error("expected started");
    env.spend(sSarvam.sessionId, 2);

    const statuses = env.services.usage.budgets().budgets;
    const zenStatus = statuses.find((b) => b.budget.id === zen.id);
    const sarvamStatus = statuses.find((b) => b.budget.id === sarvam.id);

    expect(zenStatus?.spentUsd).toBe(0);
    expect(zenStatus?.spentInr).toBeUndefined();
    expect(sarvamStatus?.spentUsd).toBe(2);
    expect(sarvamStatus?.spentInr).toBe(170);
  });

  it("Section 5.1: resolves explicit opencode reviewerModel separately from builderModel end-to-end", async () => {
    factoryEnv = createFactoryEnv({
      providers: ["opencode"],
      limits: { maxConcurrentSessions: 3 },
    });
    await factoryEnv.factory.setMode(factoryEnv.project.id, {
      mode: "software_factory",
      limits: { ...factoryEnv.project.factoryLimits, maxConcurrentSessions: 3 },
      tuning: {
        builderProvider: "opencode",
        builderModel: "gpt-6-luna",
        reviewerProvider: "opencode",
        reviewerModel: "glm-5.3-flash",
      },
    });

    const picked = pickReviewer({
      author: { provider: "opencode", model: "gpt-6-luna" },
      tuning: {
        reviewerProvider: "opencode",
        reviewerModel: "glm-5.3-flash",
        reviewerFallback: "wait",
      },
      available: ["opencode"],
      unavailable: [],
      name: (p) => p,
    });
    expect(picked).toEqual({
      wait: false,
      provider: "opencode",
      model: "glm-5.3-flash",
      crossProvider: false,
      note: null,
    });

    const item = factoryEnv.factory.data.createItem({
      projectId: factoryEnv.project.id,
      workKey: "issue:77",
      title: "Separate model review",
      summary: "Verify reviewerModel resolves independently",
      source: "issue",
      stage: "backlog",
      type: "feature",
      acceptanceCriteria: ["Works"],
      issue: {
        number: 77,
        url: "https://github.com/acme/app/issues/77",
        title: "Separate model review",
      },
    });

    await factoryEnv.factory.tick(factoryEnv.project.id);
    const building = factoryEnv.factory.data.item(item.id);
    expect(building?.builderSessionId).toBeTruthy();
    const builderSession = factoryEnv.repo.get(building?.builderSessionId as string);
    expect(builderSession).toMatchObject({ provider: "opencode", model: "gpt-6-luna" });

    // Simulate PR opened and builder idle, then tick to launch reviewer.
    const pr = factoryEnv.gh.openPr({
      sessionId: builderSession.id,
      title: "Separate model review",
      files: ["src/index.ts"],
    });
    factoryEnv.factory.data.updateItem(item.id, (i) => ({
      ...i,
      stage: "verifying",
      pr: pr.ref,
    }));
    await factoryEnv.setStatus(builderSession.id, "idle");
    await factoryEnv.factory.tick(factoryEnv.project.id);

    const verifying = factoryEnv.factory.data.item(item.id);
    expect(verifying?.reviewerSessionId).toBeTruthy();
    const reviewerSession = factoryEnv.repo.get(verifying?.reviewerSessionId as string);
    expect(reviewerSession).toMatchObject({ provider: "opencode", model: "glm-5.3-flash" });
  });
});
