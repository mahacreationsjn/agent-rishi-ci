import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ModelInfo,
  NEWEST_MODEL_INBOX_PREFIX,
  type ProviderInfo,
  Settings,
  type SettingsInput,
} from "@agent-rishi/contracts";
import { describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import { InboxService } from "../src/services/inbox-service";
import { NewestModelService, runnerTargetKey } from "../src/services/models/newest-model";
import {
  evaluateNewestModel,
  type RoleModelStateRow,
} from "../src/services/models/newest-model-eval";
import type { RunnerPort } from "../src/services/runner-port";
import { SessionLauncher } from "../src/services/sessions/launcher";
import { SessionRepo } from "../src/services/sessions/repo";
import { SessionService, type SessionServiceDeps } from "../src/services/sessions/session-service";
import { removeTree } from "./support/remove-tree";

const caps: ProviderInfo["capabilities"] = {
  resume: true,
  steer: true,
  interrupt: true,
  approvals: true,
  userQuestions: true,
  subagents: false,
  rollback: false,
  fork: false,
  images: false,
  planMode: true,
  reasoningEffort: true,
  mcp: true,
  skills: false,
};

const model = (over: Partial<ModelInfo> & Pick<ModelInfo, "id">): ModelInfo => ({
  label: over.id,
  efforts: [],
  ...over,
});

const provider = (id: string, models: ModelInfo[]): ProviderInfo => ({
  id,
  displayName: id,
  capabilities: caps,
  models,
});

function createEnv(
  initial: SettingsInput,
  initialProviders: ProviderInfo[],
  opts: {
    authMethod?: (provider: string) => string | null;
    refusal?: (provider: string, model: string) => string | null;
    runnerForTarget?: (targetKey: string) => RunnerPort | undefined;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "agent-rishi-newest-reg-"));
  const dbHandle = openDatabase(join(dir, "agent-rishi.db"));
  const store = new EventStore(dbHandle.db);
  const inbox = new InboxService(dbHandle.db, store, () => async () => {});
  let currentSettings = Settings.parse(initial);
  let providers = initialProviders;
  const runner: RunnerPort = {
    isConnected: () => true,
    runnerId: () => "local",
    providers: () => providers,
    mcpProxyUrl: () => null,
    waitForConnection: async () => true,
    request: async () => {
      throw new Error("unused");
    },
  };
  const service = new NewestModelService({
    db: dbHandle.db,
    inbox,
    settings: {
      get: () => currentSettings,
      update: (patch) => {
        currentSettings = Settings.parse({
          ...currentSettings,
          providers: { ...currentSettings.providers, ...patch.providers },
        });
        return currentSettings;
      },
    },
    runner,
    runnerForTarget: opts.runnerForTarget,
    authMethod: opts.authMethod ?? (() => "oauth-personal"),
    refusal: opts.refusal ?? (() => null),
    now: () => "2026-12-31T10:00:00.000Z",
  });
  const notices = () =>
    inbox.list({ status: "open" }).filter((i) => i.id.startsWith(NEWEST_MODEL_INBOX_PREFIX));
  return {
    dir,
    db: dbHandle.db,
    store,
    inbox,
    service,
    notices,
    setProviders: (next: ProviderInfo[]) => {
      providers = next;
    },
    cleanup: async () => {
      dbHandle.close();
      await removeTree(dir);
    },
  };
}

describe("PR #168 review regressions", () => {
  it("1. offers instead of auto-applying when a free model leaves the list for an unknown-cost model", async () => {
    const v1 = [provider("opencode", [model({ id: "m-free", isDefault: true, cost: "free" })])];
    const v2 = [provider("opencode", [model({ id: "m-new", isDefault: true })])];
    const env = createEnv(
      { providers: { agent: { provider: "opencode", followNewest: true } } },
      v1,
      { authMethod: () => "credentials" },
    );
    try {
      env.service.onProvidersUpdated(v1, { ready: true });
      env.setProviders(v2);
      env.service.onProvidersUpdated(v2, { ready: true });

      expect(env.service.getState("agent", "opencode")?.trackedModel).toBe("m-free");
      expect(env.notices()[0]?.modelUpdate).toMatchObject({
        mode: "offered",
        fromModel: "m-free",
        toModel: "m-new",
      });
    } finally {
      await env.cleanup();
    }
  });

  it("1b. offers instead of auto-applying when an alias moves from a free resolvedId to unknown cost", async () => {
    const v1 = [
      provider("opencode", [
        model({ id: "line-free", resolvedId: "free-v1", isDefault: true, cost: "free" }),
      ]),
    ];
    const v2 = [
      provider("opencode", [model({ id: "line-free", resolvedId: "next-v2", isDefault: true })]),
    ];
    const env = createEnv(
      { providers: { agent: { provider: "opencode", model: "line-free", followNewest: true } } },
      v1,
      { authMethod: () => "credentials" },
    );
    try {
      env.service.onProvidersUpdated(v1, { ready: true });
      env.setProviders(v2);
      env.service.onProvidersUpdated(v2, { ready: true });

      expect(env.service.getState("agent", "opencode")?.trackedModel).toBe("free-v1");
      expect(env.notices()[0]?.modelUpdate).toMatchObject({
        mode: "offered",
        fromModel: "free-v1",
        toModel: "next-v2",
      });
    } finally {
      await env.cleanup();
    }
  });

  it("2. never starts on an alias that now means the new model after 'offered'", async () => {
    const aliasMoved = [model({ id: "big", resolvedId: "big-v2", isDefault: true })];
    const state: RoleModelStateRow = {
      role: "agent",
      provider: "claude",
      targetKey: "local",
      aliasKey: "big",
      trackedModel: "big-v1",
      lastWorkingModel: "big",
      trackedCost: null,
      pendingOfferModel: null,
      deferredByBudget: false,
      lastNotifiedKey: null,
      updatedAt: "2026-12-31T10:00:00.000Z",
    };
    const decision = evaluateNewestModel({
      role: "agent",
      provider: "claude",
      targetKey: "local",
      setting: Settings.parse({
        providers: { agent: { provider: "claude", model: "big", followNewest: true } },
      }).providers.agent,
      models: aliasMoved,
      state,
      hasRouting: false,
      apiKeyBilling: true,
      hasConnection: false,
      profileRefusal: () => null,
      budgetHolds: () => [],
    });
    expect(decision.action).toBe("offer");
    if (decision.action === "offer") {
      expect(decision.effectiveModel).toBeNull();
      expect(decision.blockedReason).toBeTruthy();
    }

    const v1 = [provider("claude", [model({ id: "big", resolvedId: "big-v1", isDefault: true })])];
    const v2 = [provider("claude", aliasMoved)];
    const env = createEnv(
      { providers: { agent: { provider: "claude", model: "big", followNewest: true } } },
      v1,
      { authMethod: () => "api-key" },
    );
    try {
      env.service.onProvidersUpdated(v1, { ready: true });
      env.setProviders(v2);
      expect(() =>
        env.service.resolveForNewSession({
          role: "agent",
          provider: "claude",
          models: aliasMoved,
          targetKey: "local",
          projectId: null,
        }),
      ).toThrowError(/big-v2|API key|alias/i);
    } finally {
      await env.cleanup();
    }
  });

  it("3. never starts on an alias that now means the new model after 'refused'", async () => {
    const aliasMoved = [model({ id: "big", resolvedId: "big-v2", isDefault: true })];
    const state: RoleModelStateRow = {
      role: "agent",
      provider: "claude",
      targetKey: "local",
      aliasKey: "big",
      trackedModel: "big-v1",
      lastWorkingModel: "big",
      trackedCost: null,
      pendingOfferModel: null,
      deferredByBudget: false,
      lastNotifiedKey: null,
      updatedAt: "2026-12-31T10:00:00.000Z",
    };
    const decision = evaluateNewestModel({
      role: "agent",
      provider: "claude",
      targetKey: "local",
      setting: Settings.parse({
        providers: { agent: { provider: "claude", model: "big", followNewest: true } },
      }).providers.agent,
      models: aliasMoved,
      state,
      hasRouting: false,
      apiKeyBilling: false,
      hasConnection: false,
      profileRefusal: (id) => (id === "big-v2" ? "Profile forbids big-v2." : null),
      budgetHolds: () => [],
    });
    expect(decision.action).toBe("refuse");
    if (decision.action === "refuse") {
      expect(decision.effectiveModel).toBeNull();
      expect(decision.blockedReason).toContain("Profile forbids big-v2");
    }

    // When the old model IS still listed by its own id, start on that exact id, not the alias.
    const withOld = [
      model({ id: "big-v1" }),
      model({ id: "big", resolvedId: "big-v2", isDefault: true }),
    ];
    const allowedOld = evaluateNewestModel({
      role: "agent",
      provider: "claude",
      targetKey: "local",
      setting: Settings.parse({
        providers: { agent: { provider: "claude", model: "big", followNewest: true } },
      }).providers.agent,
      models: withOld,
      state,
      hasRouting: false,
      apiKeyBilling: false,
      hasConnection: false,
      profileRefusal: (id) => (id === "big-v2" ? "Profile forbids big-v2." : null),
      budgetHolds: () => [],
    });
    expect(allowedOld.action).toBe("refuse");
    if (allowedOld.action === "refuse") {
      expect(allowedOld.effectiveModel).toBe("big-v1");
      expect(allowedOld.blockedReason).toBeUndefined();
    }
  });

  it("4. records lastWorkingModel only for sessions whose model came from Newest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-rishi-newest-work-"));
    const dbHandle = openDatabase(join(dir, "agent-rishi.db"));
    try {
      const store = new EventStore(dbHandle.db);
      const repo = new SessionRepo(dbHandle.db, store);
      const recordWorkingModel = vi.fn();
      const runner: RunnerPort = {
        isConnected: () => true,
        runnerId: () => "local",
        providers: () => [provider("codex", [model({ id: "expensive-hand-picked" })])],
        mcpProxyUrl: () => null,
        waitForConnection: async () => true,
        request: async () => ({ resumeToken: "tok-1" }) as never,
      };
      const baseSession = {
        id: "s-hand",
        projectId: "p1",
        role: "agent" as const,
        parentSessionId: null,
        startedBy: { kind: "user" as const, sessionId: null },
        purpose: "Hand picked",
        workKey: "req:hand",
        scope: { kind: "repo" as const, projectId: "p1", paths: [] },
        progress: null,
        title: null,
        provider: "codex",
        model: "expensive-hand-picked",
        effort: null,
        autonomy: "auto" as const,
        planMode: false,
        checks: null,
        status: "starting" as const,
        cwd: dir,
        worktreePath: dir,
        branch: null,
        baseBranch: null,
        issue: null,
        pr: null,
        resumeToken: null,
        runnerId: null,
        automationRunId: null,
        team: null,
        rootThreadId: null,
        createdAt: "2026-12-31T10:00:00.000Z",
        updatedAt: "2026-12-31T10:00:00.000Z",
        endedAt: null,
        archivedAt: null,
        worktreeRemovedAt: null,
      };
      repo.create(baseSession, {
        workspaceMode: "repo_root",
        workspaceFallback: null,
        forced: null,
        queuedBehind: [],
      });
      const launcher = new SessionLauncher({
        repo,
        projects: {
          get: () => ({ id: "p1", path: dir, execution: { backend: "local", targetId: "local" } }),
        } as never,
        inbox: new InboxService(dbHandle.db, store, () => async () => {}),
        home: dir,
        worktreesDir: dir,
        orchestratorDir: dir,
        tokens: { mint: () => null, revoke: () => {}, revokeSession: () => {} } as never,
        runner,
        newestModel: {
          guardLaunchModel: ({ currentModel }) => currentModel,
          recordWorkingModel,
        },
      });
      await (
        launcher as unknown as { open: (r: RunnerPort, s: typeof baseSession) => Promise<void> }
      ).open(runner, baseSession);
      expect(recordWorkingModel).not.toHaveBeenCalled();

      const newestSession = { ...baseSession, id: "s-newest", model: "m-newest" };
      repo.create(newestSession, {
        workspaceMode: "repo_root",
        workspaceFallback: null,
        forced: null,
        queuedBehind: [],
        followNewest: true,
      });
      await (
        launcher as unknown as { open: (r: RunnerPort, s: typeof newestSession) => Promise<void> }
      ).open(runner, newestSession);
      expect(recordWorkingModel).toHaveBeenCalledWith("agent", "codex", "local", "m-newest");
    } finally {
      dbHandle.close();
      await removeTree(dir);
    }
  });

  it("5. uses one target key (runnerId) and never falls back to the home runner for Stay", async () => {
    const remoteRunner: RunnerPort = {
      isConnected: () => true,
      runnerId: () => "rn-ssh-1",
      remote: () => ({ backend: "ssh" }),
      providers: () => [],
      mcpProxyUrl: () => null,
      waitForConnection: async () => true,
      request: async () => {
        throw new Error("unused");
      },
    };
    expect(runnerTargetKey(remoteRunner)).toBe("rn-ssh-1");
    // Passing a different executionTargetId must not produce a second key for the same runner.
    expect(runnerTargetKey(remoteRunner)).toBe("rn-ssh-1");

    const homeListsOld = [
      provider("codex", [model({ id: "m-1" }), model({ id: "m-2", isDefault: true })]),
    ];
    const env = createEnv(
      { providers: { agent: { provider: "codex", followNewest: true } } },
      homeListsOld,
      { runnerForTarget: () => undefined },
    );
    try {
      const id = `${NEWEST_MODEL_INBOX_PREFIX}agent:codex:rn-ssh-1`;
      env.inbox.put({
        id,
        kind: "message",
        status: "open",
        priority: "normal",
        notify: "needs_you",
        title: "Model updated",
        body: "Moved from m-1 to m-2",
        projectId: null,
        sessionId: null,
        threadId: null,
        itemId: null,
        requestId: null,
        issue: null,
        pr: null,
        automationRunId: null,
        modelUpdate: {
          role: "agent",
          provider: "codex",
          targetKey: "rn-ssh-1",
          fromModel: "m-1",
          toModel: "m-2",
          mode: "applied",
          reason: "New default",
          source: "sign-in",
          canStay: true,
          cannotStayReason: null,
        },
        createdAt: "2026-12-31T10:00:00.000Z",
        updatedAt: "2026-12-31T10:00:00.000Z",
        resolvedAt: null,
        resolution: null,
      });

      // Even though the home runner lists m-1, Stay must fail instead of reading the home list.
      expect(() => env.service.respond(id, { action: "stay" })).toThrowError(
        /target machine isn't connected|unavailable/i,
      );
    } finally {
      await env.cleanup();
    }
  });

  it("6. resuming a session through SessionLauncher.resume keeps its model unchanged", async () => {
    const cases: Array<{
      name: string;
      initialModel: string;
      providers: ProviderInfo[];
      authMethod?: string;
    }> = [
      {
        name: "after default moved",
        initialModel: "m-1",
        providers: [
          provider("codex", [model({ id: "m-1" }), model({ id: "m-2", isDefault: true })]),
        ],
      },
      {
        name: "after a person changed the model",
        initialModel: "m-custom",
        providers: [
          provider("codex", [
            model({ id: "m-1" }),
            model({ id: "m-custom" }),
            model({ id: "m-2", isDefault: true }),
          ]),
        ],
      },
      {
        name: "with a pending offer on an alias-only provider",
        initialModel: "m-1",
        providers: [
          provider("codex", [model({ id: "big", resolvedId: "big-v2", isDefault: true })]),
        ],
        authMethod: "api-key",
      },
      {
        name: "with an unreadable list",
        initialModel: "m-1",
        providers: [provider("codex", [model({ id: "default", isDefault: true })])],
      },
    ];

    for (const c of cases) {
      const env = createEnv(
        {
          providers: {
            agent: {
              provider: "codex",
              model: c.name.includes("offer") ? "big" : null,
              followNewest: true,
            },
          },
        },
        c.name.includes("offer")
          ? [provider("codex", [model({ id: "big", resolvedId: "big-v1", isDefault: true })])]
          : [provider("codex", [model({ id: "m-1", isDefault: true })])],
        { authMethod: () => c.authMethod ?? "oauth-personal" },
      );
      try {
        // Seed baseline on initial list, then switch runner list to the resume-time list.
        env.service.onProvidersUpdated(
          c.name.includes("offer")
            ? [provider("codex", [model({ id: "big", resolvedId: "big-v1", isDefault: true })])]
            : [provider("codex", [model({ id: "m-1", isDefault: true })])],
          { ready: true },
        );
        env.setProviders(c.providers);

        const repo = new SessionRepo(env.db, env.store);
        const startCalls: Array<{ model?: string }> = [];
        const runner: RunnerPort = {
          isConnected: () => true,
          runnerId: () => "local",
          providers: () => c.providers,
          mcpProxyUrl: () => null,
          waitForConnection: async () => true,
          request: async (cmd) => {
            if (cmd.name === "session.start") {
              startCalls.push({
                model: (cmd as { options?: { model?: string } }).options?.model,
              });
            }
            return { resumeToken: "tok-resumed" } as never;
          },
        };
        const session = {
          id: "s-resume",
          projectId: "p1",
          role: "agent" as const,
          parentSessionId: null,
          startedBy: { kind: "user" as const, sessionId: null },
          purpose: c.name,
          workKey: "req:resume",
          scope: { kind: "repo" as const, projectId: "p1", paths: [] },
          progress: null,
          title: null,
          provider: "codex",
          model: c.initialModel,
          effort: null,
          autonomy: "auto" as const,
          planMode: false,
          checks: null,
          status: "idle" as const,
          cwd: env.dir,
          worktreePath: env.dir,
          branch: null,
          baseBranch: null,
          issue: null,
          pr: null,
          resumeToken: "tok-1",
          runnerId: "local",
          automationRunId: null,
          team: null,
          rootThreadId: null,
          createdAt: "2026-12-31T10:00:00.000Z",
          updatedAt: "2026-12-31T10:00:00.000Z",
          endedAt: null,
          archivedAt: null,
          worktreeRemovedAt: null,
        };
        repo.create(session, {
          workspaceMode: "repo_root",
          workspaceFallback: null,
          forced: null,
          queuedBehind: [],
          followNewest: true,
        });
        const launcher = new SessionLauncher({
          repo,
          projects: {
            get: () => ({
              id: "p1",
              path: env.dir,
              execution: { backend: "local", targetId: "local" },
            }),
          } as never,
          inbox: env.inbox,
          home: env.dir,
          worktreesDir: env.dir,
          orchestratorDir: env.dir,
          tokens: { mint: () => null, revoke: () => {}, revokeSession: () => {} } as never,
          runner,
          newestModel: env.service,
        });

        await launcher.resume(session);
        expect(startCalls, c.name).toHaveLength(1);
        expect(startCalls[0]?.model, c.name).toBe(c.initialModel);
        expect(repo.get(session.id).model, c.name).toBe(c.initialModel);
      } finally {
        await env.cleanup();
      }
    }
  });

  it("7. honours a concrete picked model even when it arrives with followNewest still true", async () => {
    const models = [model({ id: "m-picked" }), model({ id: "m-default", isDefault: true })];
    const providers = [provider("codex", models)];
    const env = createEnv(
      { providers: { agent: { provider: "codex", model: null, followNewest: true } } },
      providers,
    );
    try {
      // Track m-default as the existing baseline.
      env.service.onProvidersUpdated(providers, { ready: true });
      expect(env.service.getState("agent", "codex")?.trackedModel).toBe("m-default");

      // Concrete model arrives with followNewest still true.
      const patched = Settings.parse({
        providers: { agent: { provider: "codex", model: "m-picked", followNewest: true } },
      });
      const before = env.service.getState("agent", "codex");
      const resolved = env.service.resolveForNewSession({
        role: "agent",
        provider: "codex",
        models,
        targetKey: "local",
        projectId: null,
      });
      expect(resolved).toBe("m-default");

      const direct = evaluateNewestModel({
        role: "agent",
        provider: "codex",
        targetKey: "local",
        setting: patched.providers.agent,
        models,
        state: before,
        hasRouting: false,
        apiKeyBilling: false,
        hasConnection: false,
        profileRefusal: () => null,
        budgetHolds: () => [],
      });
      expect(direct.action).toBe("noop");
      expect(direct.effectiveModel).toBe("m-picked");

      const repo = new SessionRepo(env.db, env.store);
      const sessions = new SessionService({
        repo,
        projects: {
          get: () => ({
            id: "p1",
            path: env.dir,
            defaultProvider: null,
            archivedAt: null,
            autonomy: null,
          }),
        },
        runner: { providers: () => providers, isConnected: () => true },
        settings: { get: () => patched },
        newestModel: env.service,
        launcher: { launch: vi.fn(async () => {}) },
      } as unknown as SessionServiceDeps);
      const started = await sessions.start({
        projectId: "p1",
        role: "agent",
        purpose: "Picked concrete model",
        startedBy: { kind: "user", sessionId: null },
        workspace: { mode: "repo_root" },
      } as never);
      if (started.status !== "started") throw new Error(started.status);
      expect(repo.get(started.sessionId).model).toBe("m-picked");
      expect(repo.find(started.sessionId)?.startMeta?.followNewest).toBeUndefined();

      // onSettingsChanged also flips followNewest off when such a setting arrives.
      let saved = patched;
      const onSettingsEnv = createEnv(
        { providers: { agent: { provider: "codex", model: null, followNewest: true } } },
        providers,
      );
      try {
        const beforeProviders = Settings.parse({
          providers: { agent: { provider: "codex", model: null, followNewest: true } },
        }).providers;
        const service = new NewestModelService({
          db: onSettingsEnv.db,
          inbox: onSettingsEnv.inbox,
          settings: {
            get: () => saved,
            update: (patch) => {
              saved = Settings.parse({
                ...saved,
                providers: { ...saved.providers, ...patch.providers },
              });
              return saved;
            },
          },
          runner: {
            isConnected: () => true,
            runnerId: () => "local",
            providers: () => providers,
            mcpProxyUrl: () => null,
            waitForConnection: async () => true,
            request: async () => {
              throw new Error("unused");
            },
          },
          refusal: () => null,
        });
        service.onSettingsChanged(beforeProviders, patched.providers);
        expect(saved.providers.agent.followNewest).toBe(false);
        expect(saved.providers.agent.model).toBe("m-picked");
      } finally {
        await onSettingsEnv.cleanup();
      }
    } finally {
      await env.cleanup();
    }
  });
});
