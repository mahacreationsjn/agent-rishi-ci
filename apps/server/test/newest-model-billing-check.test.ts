import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ModelInfo,
  NEWEST_MODEL_INBOX_PREFIX,
  type ProviderInfo,
  type ProviderStatus,
  Settings,
  type SettingsInput,
  StartSessionRequest,
} from "@agent-rishi/contracts";
import { describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import { InboxService } from "../src/services/inbox-service";
import { NewestModelService } from "../src/services/models/newest-model";
import {
  evaluateNewestModel,
  type RoleModelStateRow,
} from "../src/services/models/newest-model-eval";
import { createModelServices } from "../src/services/models/newest-model-wiring";
import type { RunnerPort } from "../src/services/runner-port";
import { SessionRepo } from "../src/services/sessions/repo";
import { SessionService, type SessionServiceDeps } from "../src/services/sessions/session-service";
import { SetupService } from "../src/services/setup/setup-service";
import { SettingsStore } from "../src/settings-store";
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

function createEnv(initial: SettingsInput, initialProviders: ProviderInfo[]) {
  const dir = mkdtempSync(join(tmpdir(), "agent-rishi-newest-billing-"));
  const dbHandle = openDatabase(join(dir, "agent-rishi.db"));
  const store = new EventStore(dbHandle.db);
  const inbox = new InboxService(dbHandle.db, store, () => async () => {});
  const currentSettings = Settings.parse(initial);
  let providers = initialProviders;
  let authMethod: string | null | undefined;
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
    settings: { get: () => currentSettings, update: () => currentSettings },
    runner,
    authMethod: () => authMethod,
    refusal: () => null,
    now: () => "2026-12-31T10:00:00.000Z",
  });
  const repo = new SessionRepo(dbHandle.db, store);
  const sessions = new SessionService({
    repo,
    projects: {
      get: () => ({
        id: "p1",
        path: dir,
        defaultProvider: null,
        archivedAt: null,
        autonomy: null,
      }),
    },
    runner: { providers: () => providers, isConnected: () => true },
    settings: { get: () => currentSettings },
    newestModel: service,
    launcher: { launch: vi.fn(async () => {}) },
  } as unknown as SessionServiceDeps);
  const notices = () =>
    inbox.list({ status: "open" }).filter((i) => i.id.startsWith(NEWEST_MODEL_INBOX_PREFIX));
  return {
    dir,
    service,
    sessions,
    repo,
    notices,
    setAuthMethod: (next: string | null | undefined) => {
      authMethod = next;
    },
    setProviders: (next: ProviderInfo[]) => {
      providers = next;
    },
    cleanup: async () => {
      dbHandle.close();
      await removeTree(dir);
    },
  };
}

describe("issue #174: billing not checked yet since start", () => {
  it("evaluateNewestModel holds a move without applying or offering while billingChecked is false", () => {
    const state: RoleModelStateRow = {
      role: "agent",
      provider: "claude",
      targetKey: "local",
      aliasKey: null,
      trackedModel: "m-1",
      trackedCost: null,
      lastWorkingModel: "m-1",
      pendingOfferModel: null,
      deferredByBudget: false,
      lastNotifiedKey: null,
      updatedAt: "2026-12-31T10:00:00.000Z",
    };
    const setting = Settings.parse({
      providers: { agent: { provider: "claude", followNewest: true } },
    }).providers.agent;

    // Tracked model still listed -> noop on m-1
    const withOld = evaluateNewestModel({
      role: "agent",
      provider: "claude",
      targetKey: "local",
      setting,
      models: [model({ id: "m-1" }), model({ id: "m-2", isDefault: true })],
      state,
      hasRouting: false,
      apiKeyBilling: false,
      billingChecked: false,
      hasConnection: false,
      profileRefusal: () => null,
      budgetHolds: () => [],
    });
    expect(withOld).toEqual({ action: "noop", effectiveModel: "m-1", waitingForBilling: true });

    // Tracked model gone -> noop with blockedReason
    const withoutOld = evaluateNewestModel({
      role: "agent",
      provider: "claude",
      targetKey: "local",
      setting,
      models: [model({ id: "m-2", isDefault: true })],
      state,
      hasRouting: false,
      apiKeyBilling: false,
      billingChecked: false,
      hasConnection: false,
      profileRefusal: () => null,
      budgetHolds: () => [],
    });
    expect(withoutOld.action).toBe("noop");
    expect(withoutOld.effectiveModel).toBeNull();
    if (withoutOld.action === "noop") {
      expect(withoutOld.blockedReason).toMatch(/billed|billing/i);
    }
  });

  it("waits before the first check, starts on m-1 in between, then offers for API-key billing", async () => {
    const v1 = [provider("claude", [model({ id: "m-1", isDefault: true })])];
    const v2 = [provider("claude", [model({ id: "m-1" }), model({ id: "m-2", isDefault: true })])];
    const env = createEnv({ providers: { agent: { provider: "claude", followNewest: true } } }, v1);
    try {
      // Seed baseline before restart (when billing was checked as api_key).
      env.setAuthMethod("api_key");
      env.service.onProvidersUpdated(v1, { ready: true });
      expect(env.service.getState("agent", "claude")?.trackedModel).toBe("m-1");

      // Simulate restart: billing not checked yet, new default list arrives.
      env.setAuthMethod(undefined);
      env.setProviders(v2);
      env.service.onProvidersUpdated(v2, { ready: true });
      expect(env.service.getState("agent", "claude")).toMatchObject({
        trackedModel: "m-1",
        pendingOfferModel: null,
        lastNotifiedKey: null,
      });
      expect(env.notices()).toHaveLength(0);

      // Session started in between keeps tracked m-1.
      const mid = await env.sessions.start(
        StartSessionRequest.parse({ projectId: "p1", purpose: "Before billing check" }),
      );
      if (mid.status !== "started") throw new Error(mid.status);
      expect(env.repo.get(mid.sessionId).model).toBe("m-1");
      expect(env.notices()).toHaveLength(0);

      // First setup check finishes with api_key -> re-evaluates and offers m-2.
      env.setAuthMethod("api_key");
      env.service.onBillingChecked();
      expect(env.service.getState("agent", "claude")).toMatchObject({
        trackedModel: "m-1",
        pendingOfferModel: "m-2",
      });
      expect(env.notices()).toHaveLength(1);
      expect(env.notices()[0]?.modelUpdate).toMatchObject({
        mode: "offered",
        source: "api",
        fromModel: "m-1",
        toModel: "m-2",
      });
    } finally {
      await env.cleanup();
    }
  });

  it("waits before the first check, starts on m-1 in between, then applies for subscription billing", async () => {
    const v1 = [provider("claude", [model({ id: "m-1", isDefault: true })])];
    const v2 = [provider("claude", [model({ id: "m-1" }), model({ id: "m-2", isDefault: true })])];
    const env = createEnv({ providers: { agent: { provider: "claude", followNewest: true } } }, v1);
    try {
      env.setAuthMethod("claude.ai");
      env.service.onProvidersUpdated(v1, { ready: true });

      // Simulate restart: billing not checked yet, new default list arrives.
      env.setAuthMethod(undefined);
      env.setProviders(v2);
      env.service.onProvidersUpdated(v2, { ready: true });
      expect(env.service.getState("agent", "claude")).toMatchObject({
        trackedModel: "m-1",
        pendingOfferModel: null,
        lastNotifiedKey: null,
      });
      expect(env.notices()).toHaveLength(0);

      // Session started in between keeps tracked m-1.
      const mid = await env.sessions.start(
        StartSessionRequest.parse({ projectId: "p1", purpose: "Before billing check" }),
      );
      if (mid.status !== "started") throw new Error(mid.status);
      expect(env.repo.get(mid.sessionId).model).toBe("m-1");
      expect(env.notices()).toHaveLength(0);

      // First setup check finishes with claude.ai subscription -> applies m-2.
      env.setAuthMethod("claude.ai");
      env.service.onBillingChecked();
      expect(env.service.getState("agent", "claude")?.trackedModel).toBe("m-2");
      expect(env.notices()).toHaveLength(1);
      expect(env.notices()[0]?.modelUpdate).toMatchObject({
        mode: "applied",
        source: "sign-in",
        fromModel: "m-1",
        toModel: "m-2",
      });
    } finally {
      await env.cleanup();
    }
  });

  it("blocks a session started in between when the tracked model is no longer listed", async () => {
    const v1 = [provider("claude", [model({ id: "big", resolvedId: "big-v1", isDefault: true })])];
    const v2 = [provider("claude", [model({ id: "big", resolvedId: "big-v2", isDefault: true })])];
    const env = createEnv(
      { providers: { agent: { provider: "claude", model: "big", followNewest: true } } },
      v1,
    );
    try {
      env.setAuthMethod("api_key");
      env.service.onProvidersUpdated(v1, { ready: true });

      env.setAuthMethod(undefined);
      env.setProviders(v2);
      env.service.onProvidersUpdated(v2, { ready: true });
      expect(env.service.getState("agent", "claude")).toMatchObject({
        trackedModel: "big-v1",
        pendingOfferModel: null,
        lastNotifiedKey: null,
      });
      expect(env.notices()).toHaveLength(0);

      await expect(
        env.sessions.start(
          StartSessionRequest.parse({ projectId: "p1", purpose: "Alias moved before check" }),
        ),
      ).rejects.toThrowError(/Waiting to check how claude is billed/i);

      env.setAuthMethod("api_key");
      env.service.onBillingChecked();
      expect(env.notices()[0]?.modelUpdate).toMatchObject({
        mode: "offered",
        fromModel: "big-v1",
        toModel: "big-v2",
      });
    } finally {
      await env.cleanup();
    }
  });

  it("treats a completed check that cannot tell billing (OpenCode) by model cost metadata", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-rishi-newest-wire-"));
    const dbHandle = openDatabase(join(dir, "agent-rishi.db"));
    try {
      const store = new EventStore(dbHandle.db);
      const inbox = new InboxService(dbHandle.db, store, () => async () => {});
      const settings = new SettingsStore(join(dir, "settings.json"));
      settings.update({ providers: { agent: { provider: "opencode", followNewest: true } } });

      const vFree1 = [
        provider("opencode", [model({ id: "free-1", isDefault: true, cost: "free" })]),
      ];
      const vFree2 = [
        provider("opencode", [
          model({ id: "free-1", cost: "free" }),
          model({ id: "free-2", isDefault: true, cost: "free" }),
        ]),
      ];
      const vUnknown = [
        provider("opencode", [
          model({ id: "free-2", cost: "free" }),
          model({ id: "unknown-3", isDefault: true }),
        ]),
      ];
      let providers = vFree1;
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
      let setupRef: SetupService | undefined;
      const { newestModel } = createModelServices({
        paths: { profiles: join(dir, "profiles") },
        db: dbHandle.db,
        store,
        inbox,
        settings,
        runner,
        runners: { forRunnerId: () => runner } as never,
        connections: { list: () => [] } as never,
        mediaEngines: [],
        setup: () => setupRef,
        usage: () => undefined,
      });
      const opencodeStatus: ProviderStatus = {
        providerId: "opencode",
        installed: true,
        version: "1.0.0",
        executablePath: "/usr/bin/opencode",
        loggedIn: true,
        authMethod: "credentials",
        account: null,
        loginExpiresAt: null,
        supported: true,
        issues: [],
        checkedAt: "2026-12-31T10:00:00.000Z",
        level: "verified",
      };
      setupRef = new SetupService({
        exec: async () => ({
          code: 1,
          stdout: "",
          stderr: "",
          notFound: false,
          timedOut: false,
          path: null,
        }),
        settings,
        detectProviders: async () => [opencodeStatus],
        onChecked: () => newestModel.onBillingChecked(),
      });

      // Establish baseline free-1, then move to free-2 BEFORE setup check completes.
      newestModel.onProvidersUpdated(vFree1, { ready: true });
      providers = vFree2;
      newestModel.onProvidersUpdated(vFree2, { ready: true });
      expect(newestModel.getState("agent", "opencode")?.trackedModel).toBe("free-1");

      // Setup check finishes with "credentials" (can't tell billing) -> free -> free applies.
      await setupRef.status({ refresh: true });
      expect(newestModel.getState("agent", "opencode")?.trackedModel).toBe("free-2");

      // free -> unknown still only offers.
      providers = vUnknown;
      newestModel.onProvidersUpdated(vUnknown, { ready: true });
      expect(newestModel.getState("agent", "opencode")).toMatchObject({
        trackedModel: "free-2",
        pendingOfferModel: "unknown-3",
      });
    } finally {
      dbHandle.close();
      await removeTree(dir);
    }
  });

  it("ends the billing hold automatically on a headless server with no UI request", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-rishi-newest-headless-"));
    const dbHandle = openDatabase(join(dir, "agent-rishi.db"));
    try {
      const store = new EventStore(dbHandle.db);
      const inbox = new InboxService(dbHandle.db, store, () => async () => {});
      const settings = new SettingsStore(join(dir, "settings.json"));
      settings.update({
        providers: { agent: { provider: "claude", model: "big", followNewest: true } },
      });

      const v1 = [
        provider("claude", [model({ id: "big", resolvedId: "big-v1", isDefault: true })]),
      ];
      const v2 = [
        provider("claude", [model({ id: "big", resolvedId: "big-v2", isDefault: true })]),
      ];
      let providers = v1;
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
      const deferred = Promise.withResolvers<ProviderStatus[]>();
      const detectProviders = vi.fn(() => deferred.promise);
      let setupRef: SetupService | undefined;
      const { newestModel } = createModelServices({
        paths: { profiles: join(dir, "profiles") },
        db: dbHandle.db,
        store,
        inbox,
        settings,
        runner,
        runners: { forRunnerId: () => runner } as never,
        connections: { list: () => [] } as never,
        mediaEngines: [],
        setup: () => setupRef,
        usage: () => undefined,
      });
      setupRef = new SetupService({
        exec: async () => ({
          code: 1,
          stdout: "",
          stderr: "",
          notFound: false,
          timedOut: false,
          path: null,
        }),
        settings,
        detectProviders,
        onChecked: () => newestModel.onBillingChecked(),
      });

      // Establish baseline big-v1, then simulate the alias moving before any setup check runs.
      newestModel.onProvidersUpdated(v1, { ready: true });
      expect(detectProviders).not.toHaveBeenCalled();
      providers = v2;
      newestModel.onProvidersUpdated(v2, { ready: true });

      // Moving to big-v2 hit the billing hold and started the check without any UI request.
      expect(detectProviders).toHaveBeenCalledTimes(1);
      expect(newestModel.getState("agent", "claude")).toMatchObject({
        trackedModel: "big-v1",
        pendingOfferModel: null,
        lastNotifiedKey: null,
      });

      // While the check is still in flight, a new session waits with the billing-check reason
      // and does not start a second duplicate check.
      expect(() =>
        newestModel.resolveForNewSession({
          role: "agent",
          provider: "claude",
          models: v2[0]?.models ?? [],
          targetKey: "local",
          projectId: null,
        }),
      ).toThrowError(/Waiting to check how claude is billed/i);
      expect(detectProviders).toHaveBeenCalledTimes(1);

      // Once the background check finishes (api_key), the hold ends and the offer is posted.
      deferred.resolve([
        {
          providerId: "claude",
          installed: true,
          version: "1.0.0",
          executablePath: "/usr/bin/claude",
          loggedIn: true,
          authMethod: "api_key",
          account: null,
          loginExpiresAt: null,
          supported: true,
          issues: [],
          checkedAt: "2026-12-31T10:00:00.000Z",
          level: "verified",
        },
      ]);
      // The check runs on its own: a busy machine takes longer than the default second.
      await vi.waitFor(() => {
        expect(newestModel.getState("agent", "claude")?.pendingOfferModel).toBe("big-v2");
      }, 20_000);
      expect(
        inbox.list({ status: "open" }).find((i) => i.id.startsWith(NEWEST_MODEL_INBOX_PREFIX))
          ?.modelUpdate,
      ).toMatchObject({ mode: "offered", source: "api", fromModel: "big-v1", toModel: "big-v2" });
    } finally {
      dbHandle.close();
      await removeTree(dir);
    }
  });
});
