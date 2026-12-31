import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ModelInfo,
  NEWEST_MODEL_INBOX_PREFIX,
  type ProviderInfo,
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
import type { RunnerPort } from "../src/services/runner-port";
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

const unreadableLists: Array<{ name: string; models: ModelInfo[] }> = [
  { name: "empty list", models: [] },
  { name: "bare default entry", models: [model({ id: "default", isDefault: true })] },
];

function createEnv(
  initial: SettingsInput,
  initialProviders: ProviderInfo[],
  opts: {
    authMethod?: (provider: string) => string | null;
    refusal?: (provider: string, model: string) => string | null;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "agent-rishi-newest-unreadable-"));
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
      update: () => currentSettings,
    },
    runner,
    authMethod: opts.authMethod ?? (() => "oauth-personal"),
    refusal: opts.refusal ?? (() => null),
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
    service,
    sessions,
    repo,
    notices,
    setSettings: (next: SettingsInput) => {
      currentSettings = Settings.parse(next);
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

describe("issue #174: unreadable model list with pending offer or refusal", () => {
  for (const list of unreadableLists) {
    it(`evaluateNewestModel does not return alias when an offer is pending (${list.name})`, () => {
      const state: RoleModelStateRow = {
        role: "agent",
        provider: "claude",
        targetKey: "local",
        aliasKey: "big",
        trackedModel: "big-v1",
        trackedCost: null,
        lastWorkingModel: "big",
        pendingOfferModel: "big-v2",
        deferredByBudget: false,
        lastNotifiedKey: "offer:big-v1->big-v2:gone",
        updatedAt: "2026-12-31T10:00:00.000Z",
      };
      const decision = evaluateNewestModel({
        role: "agent",
        provider: "claude",
        targetKey: "local",
        setting: Settings.parse({
          providers: { agent: { provider: "claude", model: "big", followNewest: true } },
        }).providers.agent,
        models: list.models,
        state,
        hasRouting: false,
        apiKeyBilling: true,
        hasConnection: false,
        profileRefusal: () => null,
        budgetHolds: () => [],
      });
      expect(decision.action).toBe("noop");
      expect(decision.effectiveModel).toBeNull();
      if (decision.action === "noop") {
        expect(decision.blockedReason).toMatch(/big-v2|API key/i);
      }
    });

    it(`evaluateNewestModel does not return alias when a refusal is pending (${list.name})`, () => {
      const state: RoleModelStateRow = {
        role: "agent",
        provider: "claude",
        targetKey: "local",
        aliasKey: "big",
        trackedModel: "big-v1",
        trackedCost: null,
        lastWorkingModel: "big",
        pendingOfferModel: null,
        deferredByBudget: false,
        lastNotifiedKey: "refuse:profile:big-v1->big-v2:Profile forbids big-v2.",
        updatedAt: "2026-12-31T10:00:00.000Z",
      };
      const decision = evaluateNewestModel({
        role: "agent",
        provider: "claude",
        targetKey: "local",
        setting: Settings.parse({
          providers: { agent: { provider: "claude", model: "big", followNewest: true } },
        }).providers.agent,
        models: list.models,
        state,
        hasRouting: false,
        apiKeyBilling: false,
        hasConnection: false,
        profileRefusal: (id) => (id === "big-v2" ? "Profile forbids big-v2." : null),
        budgetHolds: () => [],
      });
      expect(decision.action).toBe("noop");
      expect(decision.effectiveModel).toBeNull();
      if (decision.action === "noop") {
        expect(decision.blockedReason).toContain("Profile forbids big-v2.");
      }
    });

    it(`session start waits instead of starting on alias when an offer is pending (${list.name})`, async () => {
      const v1 = [
        provider("claude", [model({ id: "big", resolvedId: "big-v1", isDefault: true })]),
      ];
      const v2 = [
        provider("claude", [model({ id: "big", resolvedId: "big-v2", isDefault: true })]),
      ];
      const env = createEnv(
        { providers: { agent: { provider: "claude", model: "big", followNewest: true } } },
        v1,
        { authMethod: () => "api-key" },
      );
      try {
        env.service.onProvidersUpdated(v1, { ready: true });
        env.setProviders(v2);
        env.service.onProvidersUpdated(v2, { ready: true });
        expect(env.service.getState("agent", "claude")?.pendingOfferModel).toBe("big-v2");
        expect(env.notices()).toHaveLength(1);

        // Now the model list becomes unreadable: state and notice are unchanged, session waits.
        const unreadable = [provider("claude", list.models)];
        env.setProviders(unreadable);
        env.service.onProvidersUpdated(unreadable, { ready: true });
        expect(env.service.getState("agent", "claude")?.pendingOfferModel).toBe("big-v2");
        expect(env.notices()).toHaveLength(1);

        await expect(
          env.sessions.start(
            StartSessionRequest.parse({ projectId: "p1", purpose: "After offer" }),
          ),
        ).rejects.toThrowError(/API key|alias/i);
        expect(() =>
          env.service.guardLaunchModel({
            role: "agent",
            provider: "claude",
            models: list.models,
            targetKey: "local",
            currentModel: "big",
          }),
        ).toThrowError(/API key|alias/i);
      } finally {
        await env.cleanup();
      }
    });

    it(`session start waits instead of starting on alias when a refusal is pending (${list.name})`, async () => {
      const v1 = [
        provider("claude", [model({ id: "big", resolvedId: "big-v1", isDefault: true })]),
      ];
      const v2 = [
        provider("claude", [model({ id: "big", resolvedId: "big-v2", isDefault: true })]),
      ];
      const env = createEnv(
        { providers: { agent: { provider: "claude", model: "big", followNewest: true } } },
        v1,
        { refusal: (_p, id) => (id === "big-v2" ? "Profile forbids big-v2." : null) },
      );
      try {
        env.service.onProvidersUpdated(v1, { ready: true });
        env.setProviders(v2);
        env.service.onProvidersUpdated(v2, { ready: true });
        expect(env.notices()).toHaveLength(1);

        // Now the model list becomes unreadable: state and notice are unchanged, session waits.
        const unreadable = [provider("claude", list.models)];
        env.setProviders(unreadable);
        env.service.onProvidersUpdated(unreadable, { ready: true });
        expect(env.notices()).toHaveLength(1);

        await expect(
          env.sessions.start(
            StartSessionRequest.parse({ projectId: "p1", purpose: "After refusal" }),
          ),
        ).rejects.toThrowError(/Profile forbids big-v2/i);
        expect(() =>
          env.service.guardLaunchModel({
            role: "agent",
            provider: "claude",
            models: list.models,
            targetKey: "local",
            currentModel: "big",
          }),
        ).toThrowError(/Profile forbids big-v2/i);
      } finally {
        await env.cleanup();
      }
    });

    it(`starts on the old model when its own id was listed before (${list.name})`, async () => {
      const v1 = [
        provider("claude", [
          model({ id: "big-v1" }),
          model({ id: "big", resolvedId: "big-v1", isDefault: true }),
        ]),
      ];
      const v2 = [
        provider("claude", [
          model({ id: "big-v1" }),
          model({ id: "big", resolvedId: "big-v2", isDefault: true }),
        ]),
      ];
      const env = createEnv(
        { providers: { agent: { provider: "claude", model: "big", followNewest: true } } },
        v1,
        { authMethod: () => "api-key" },
      );
      try {
        env.service.recordWorkingModel("agent", "claude", "local", "big");
        env.service.onProvidersUpdated(v1, { ready: true });
        env.setProviders(v2);
        env.service.onProvidersUpdated(v2, { ready: true });
        expect(env.notices()[0]?.modelUpdate?.canStay).toBe(true);

        env.setProviders([provider("claude", list.models)]);
        const started = await env.sessions.start(
          StartSessionRequest.parse({ projectId: "p1", purpose: "Stay on old id" }),
        );
        if (started.status !== "started") throw new Error(started.status);
        expect(env.repo.get(started.sessionId).model).toBe("big-v1");
        expect(
          env.service.guardLaunchModel({
            role: "agent",
            provider: "claude",
            models: list.models,
            targetKey: "local",
            currentModel: "big-v1",
          }),
        ).toBe("big-v1");
      } finally {
        await env.cleanup();
      }
    });

    it(`still honours a hand-picked concrete model while unreadable (${list.name})`, async () => {
      const v1 = [
        provider("claude", [model({ id: "big", resolvedId: "big-v1", isDefault: true })]),
      ];
      const v2 = [
        provider("claude", [model({ id: "big", resolvedId: "big-v2", isDefault: true })]),
      ];
      const env = createEnv(
        { providers: { agent: { provider: "claude", model: "big", followNewest: true } } },
        v1,
        { authMethod: () => "api-key" },
      );
      try {
        env.service.onProvidersUpdated(v1, { ready: true });
        env.setProviders(v2);
        env.service.onProvidersUpdated(v2, { ready: true });
        env.setProviders([provider("claude", list.models)]);

        // Stored hand-pick (followNewest: false)
        env.setSettings({
          providers: { agent: { provider: "claude", model: "m-hand", followNewest: false } },
        });
        const first = await env.sessions.start(
          StartSessionRequest.parse({ projectId: "p1", purpose: "Hand picked" }),
        );
        if (first.status !== "started") throw new Error(first.status);
        expect(env.repo.get(first.sessionId).model).toBe("m-hand");

        // Different concrete model arriving with followNewest still true
        env.setSettings({
          providers: { agent: { provider: "claude", model: "m-hand-2", followNewest: true } },
        });
        const second = await env.sessions.start(
          StartSessionRequest.parse({ projectId: "p1", purpose: "Hand picked 2" }),
        );
        if (second.status !== "started") throw new Error(second.status);
        expect(env.repo.get(second.sessionId).model).toBe("m-hand-2");
        expect(
          env.service.guardLaunchModel({
            role: "agent",
            provider: "claude",
            models: list.models,
            targetKey: "local",
            currentModel: "m-hand-2",
          }),
        ).toBe("m-hand-2");
      } finally {
        await env.cleanup();
      }
    });
  }

  it("clears a pending refusal when the readable list reverts to the tracked model", async () => {
    const v1 = [provider("claude", [model({ id: "big", resolvedId: "big-v1", isDefault: true })])];
    const v2 = [provider("claude", [model({ id: "big", resolvedId: "big-v2", isDefault: true })])];
    const env = createEnv(
      { providers: { agent: { provider: "claude", model: "big", followNewest: true } } },
      v1,
      { refusal: (_p, id) => (id === "big-v2" ? "Profile forbids big-v2." : null) },
    );
    try {
      env.service.onProvidersUpdated(v1, { ready: true });
      env.setProviders(v2);
      env.service.onProvidersUpdated(v2, { ready: true });
      expect(env.service.getState("agent", "claude")?.lastNotifiedKey).toMatch(/^refuse:/);

      // Revert back to v1 -> refusal is no longer pending
      env.setProviders(v1);
      env.service.onProvidersUpdated(v1, { ready: true });
      expect(env.service.getState("agent", "claude")?.lastNotifiedKey).toBeNull();

      // List becomes unreadable -> no longer blocked
      env.setProviders([provider("claude", [])]);
      const started = await env.sessions.start(
        StartSessionRequest.parse({ projectId: "p1", purpose: "After revert" }),
      );
      if (started.status !== "started") throw new Error(started.status);
      expect(env.repo.get(started.sessionId).model).toBe("big");
    } finally {
      await env.cleanup();
    }
  });
});
