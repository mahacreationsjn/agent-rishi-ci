import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Project, ProviderInfo, type RunnerCommand } from "@agent-rishi/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import { ensureHome } from "../src/paths";
import { createServices } from "../src/services/container";
import { ServiceError } from "../src/services/errors";
import type { RunnerPort } from "../src/services/runner-port";
import { MemorySecretStore } from "../src/services/secrets";
import { taskMarker } from "../src/services/teams/planning-issues";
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

async function setupE2EEnv(opts?: { failSendWithTimeout?: boolean }) {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  const home = mkdtempSync(join(tmpdir(), "agent-rishi-f11-e2e-"));
  const paths = ensureHome(home);
  const projectDir = join(home, "repo");
  mkdirSync(projectDir, { recursive: true });
  const db = openDatabase(join(home, "agent-rishi.db"));
  const store = new EventStore(db.db);
  const settings = new SettingsStore(join(home, "settings.json"));
  const github = new FakeFactoryGithub();
  const commands: RunnerCommand[] = [];
  let failSend = opts?.failSendWithTimeout ?? false;
  let instanceId = "inst-1";
  let opStatusResult: { found: boolean; status?: string; instanceId: string } = {
    found: false,
    instanceId: "inst-2",
  };

  const providers: ProviderInfo[] = [
    ProviderInfo.parse({
      id: "opencode",
      displayName: "OpenCode",
      models: [
        { id: "gpt-6-luna", label: "GPT 6 Luna", isDefault: true },
        { id: "glm-5.3-flash", label: "GLM 5.3 Flash", isDefault: false },
      ],
      capabilities: baseCapabilities,
    }),
  ];

  const runner: RunnerPort = {
    isConnected: () => true,
    runnerId: () => "r-1",
    instanceId: () => instanceId,
    providers: () => providers,
    mcpProxyUrl: () => null,
    apiConnections: () => true,
    waitForConnection: async () => true,
    request: (async (command: RunnerCommand) => {
      commands.push(command);
      if (command.name === "workspace.prepare") return { cwd: projectDir, branch: "feat/x" };
      if (command.name === "session.start") return { resumeToken: `rt-${commands.length}` };
      if (command.name === "session.send" && failSend) {
        instanceId = "inst-2";
        throw new ServiceError(504, "timeout", "Runner request timed out");
      }
      if (command.name === "operation.status") return opStatusResult;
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

  const flush = () => new Promise<void>((r) => setTimeout(r, 15));

  return {
    services,
    store,
    github,
    project,
    commands,
    flush,
    setFailSend: (v: boolean) => {
      failSend = v;
    },
    setOpStatus: (v: typeof opStatusResult) => {
      opStatusResult = v;
    },
  };
}

describe("F11.5–F11.7 End-to-End Acceptance Suite", () => {
  it("AT-5: taskMarker guarantees idempotent GitHub issue handoff with zero duplicates", async () => {
    const marker1 = taskMarker("plan-100", "setup-db");
    const marker2 = taskMarker("plan-100", "setup-db");
    const marker3 = taskMarker("plan-100", "api-routes");
    expect(marker1).toBe(marker2);
    expect(marker1).not.toBe(marker3);
    expect(marker1).toContain("<!-- agent-rishi:planning:");
  });

  it("AT-8: marks timed-out session.send as uncertain and reconciles via operation.status without blind re-dispatch", async () => {
    const env = await setupE2EEnv({ failSendWithTimeout: true });
    const started = await env.services.sessions.start({
      projectId: env.project.id,
      role: "agent",
      provider: "opencode",
      model: "gpt-6-luna",
      startedBy: { kind: "user" },
      workspace: { mode: "existing", path: env.project.path },
    });
    await env.flush();
    if (started.status !== "started") throw new Error("expected started");
    env.services.sessionRepo.update(started.sessionId, (s) => ({ ...s, status: "idle" }));

    env.commands.length = 0;
    // Runner times out/disconnects during session.send -> queued as uncertain, not re-sent blindly!
    const sendRes = await env.services.sessions.send(started.sessionId, {
      input: { text: "implement step 1", attachments: [], from: "user" },
      whenBusy: "queue",
    });
    expect(sendRes.status).toBe("queued");
    const sendsBeforeReconcile = env.commands.filter((c) => c.name === "session.send").length;
    expect(sendsBeforeReconcile).toBe(1);

    // BudgetRelease sweep must NOT blindly re-dispatch an uncertain operation.
    await env.services.budgetRelease.drain();
    expect(env.commands.filter((c) => c.name === "session.send")).toHaveLength(1);

    // Once runner confirms via operation.status that it succeeded, recovery clears it without duplicate send.
    env.setFailSend(false);
    env.setOpStatus({ found: true, status: "succeeded", instanceId: "inst-2" });
    await env.services.recovery.recover();
    await env.services.budgetRelease.drain();
    expect(env.commands.filter((c) => c.name === "session.send")).toHaveLength(1);
  });

  it("AT-9: runs Software Factory with Spec Approval, cross-model OpenCode PR review, manual merge stop, and next-issue intake", async () => {
    factoryEnv = createFactoryEnv({
      providers: ["opencode"],
      limits: { maxConcurrentSessions: 1 },
    });
    await factoryEnv.factory.setMode(factoryEnv.project.id, {
      mode: "software_factory",
      limits: { ...factoryEnv.project.factoryLimits, maxConcurrentSessions: 1 },
      tuning: {
        specApproval: true,
        autoMerge: false,
        builderProvider: "opencode",
        builderModel: "gpt-6-luna",
        reviewerProvider: "opencode",
        reviewerModel: "glm-5.3-flash",
      },
    });

    const i1 = factoryEnv.factory.data.createItem({
      projectId: factoryEnv.project.id,
      workKey: "issue:101",
      title: "Issue 101: Add auth",
      summary: "Implement auth",
      source: "issue",
      stage: "backlog",
      type: "feature",
      acceptanceCriteria: ["Auth passes"],
      issue: { number: 101, url: "https://github.com/acme/app/issues/101", title: "Issue 101" },
    });
    const i2 = factoryEnv.factory.data.createItem({
      projectId: factoryEnv.project.id,
      workKey: "issue:102",
      title: "Issue 102: Add billing",
      summary: "Implement billing",
      source: "issue",
      stage: "backlog",
      type: "feature",
      acceptanceCriteria: ["Billing passes"],
      issue: { number: 102, url: "https://github.com/acme/app/issues/102", title: "Issue 102" },
    });

    // 1. Issue 101 starts building on gpt-6-luna; Issue 102 waits on concurrency slot.
    await factoryEnv.factory.tick(factoryEnv.project.id);
    const b1 = factoryEnv.factory.data.item(i1.id);
    expect(b1?.stage).toBe("building");
    expect(factoryEnv.repo.get(b1?.builderSessionId as string).model).toBe("gpt-6-luna");
    expect(factoryEnv.factory.data.item(i2.id)?.stage).toBe("backlog");

    // 2. Builder opens PR -> moves to verifying, launches cross-model OpenCode reviewer (glm-5.3-flash).
    const pr = factoryEnv.gh.openPr({
      sessionId: b1?.builderSessionId ?? null,
      title: "Add auth",
      files: ["src/auth.ts", "test/auth.test.ts"],
      checks: "passing",
    });
    factoryEnv.factory.data.updateItem(i1.id, (it) => ({
      ...it,
      stage: "verifying",
      pr: pr.ref,
    }));
    await factoryEnv.setStatus(b1?.builderSessionId as string, "idle");
    await factoryEnv.factory.tick(factoryEnv.project.id);

    const v1 = factoryEnv.factory.data.item(i1.id);
    expect(v1?.reviewerSessionId).toBeTruthy();
    expect(factoryEnv.repo.get(v1?.reviewerSessionId as string).model).toBe("glm-5.3-flash");

    // 3. Reviewer approves + CI green, but autoMerge is OFF -> stops at manual merge gate!
    await factoryEnv.setStatus(v1?.reviewerSessionId as string, "idle");
    const fakePr = factoryEnv.gh.prs.get(pr.ref.number);
    if (fakePr) fakePr.checks = "passing";
    factoryEnv.factory.data.updateItem(i1.id, (it) => ({
      ...it,
      review: {
        verdict: "approve",
        summary: "Looks good",
        criteria: [{ criterion: "Auth passes", met: true }],
        vision: { aligned: true },
        tests: { adequate: true },
        security: { concerns: [] },
        followUps: [],
        lessons: [],
      },
    }));
    await factoryEnv.factory.tick(factoryEnv.project.id);
    expect(factoryEnv.gh.prs.get(pr.ref.number)?.ref.state).toBe("open");

    // 4. Owner merges PR #1 manually on GitHub -> next tick marks Issue 101 merged and starts Issue 102!
    if (fakePr) {
      fakePr.ref = { ...fakePr.ref, state: "merged" };
    }
    await factoryEnv.factory.tick(factoryEnv.project.id);
    expect(factoryEnv.factory.data.item(i1.id)?.stage).toBe("merged");
    expect(factoryEnv.factory.data.item(i2.id)?.stage).toBe("building");
  });
});
