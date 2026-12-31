import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BudgetHold,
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

function createEnv(
  initial: SettingsInput,
  initialProviders: ProviderInfo[],
  opts: {
    authMethod?: (provider: string) => string | null;
    refusal?: (provider: string, model: string) => string | null;
    budgetHolds?: (input: {
      role: string;
      provider: string;
      model: string | null;
      projectId: string | null;
    }) => readonly BudgetHold[];
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "agent-rishi-newest-"));
  const dbHandle = openDatabase(join(dir, "agent-rishi.db"));
  const store = new EventStore(dbHandle.db);
  const inbox = new InboxService(dbHandle.db, store, () => async () => {});
  let currentSettings = Settings.parse(initial);
  let providers = initialProviders;
  const settingsChanged = vi.fn();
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
  const makeService = () =>
    new NewestModelService({
      db: dbHandle.db,
      inbox,
      settings: {
        get: () => currentSettings,
        update: (patch) => {
          currentSettings = Settings.parse({
            ...currentSettings,
            providers: {
              ...currentSettings.providers,
              ...(patch.providers.orchestrator
                ? {
                    orchestrator: {
                      ...currentSettings.providers.orchestrator,
                      ...patch.providers.orchestrator,
                    },
                  }
                : {}),
              ...(patch.providers.pm
                ? { pm: { ...currentSettings.providers.pm, ...patch.providers.pm } }
                : {}),
              ...(patch.providers.agent
                ? { agent: { ...currentSettings.providers.agent, ...patch.providers.agent } }
                : {}),
            },
          });
          return currentSettings;
        },
      },
      runner,
      authMethod: opts.authMethod ?? (() => "oauth-personal"),
      refusal: opts.refusal ?? (() => null),
      budgetHolds: opts.budgetHolds,
      onSettingsChanged: settingsChanged,
      now: () => "2026-12-31T10:00:00.000Z",
    });

  const service = makeService();
  const notices = () =>
    inbox.list({ status: "open" }).filter((i) => i.id.startsWith(NEWEST_MODEL_INBOX_PREFIX));
  return {
    dir,
    db: dbHandle.db,
    store,
    inbox,
    service,
    makeService,
    settingsChanged,
    notices,
    getSettings: () => currentSettings,
    setSettings: (next: Settings) => {
      currentSettings = next;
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

describe("NewestModelService", () => {
  it("establishes baseline silently on first enable, restart, and sign-out/sign-in", async () => {
    const v1 = [provider("claude", [model({ id: "m-1", isDefault: true })])];
    const env = createEnv(
      {
        providers: {
          agent: { provider: "claude", model: null, effort: null, followNewest: false },
        },
      },
      v1,
    );
    try {
      const before = env.getSettings().providers;
      env.setSettings(
        Settings.parse({
          ...env.getSettings(),
          providers: {
            ...before,
            agent: { ...before.agent, followNewest: true },
          },
        }),
      );
      env.service.onSettingsChanged(before, env.getSettings().providers);
      expect(env.notices()).toHaveLength(0);
      expect(env.service.getState("agent", "claude")?.trackedModel).toBe("m-1");

      // Simulated server restart over the same SQLite DB
      const restarted = env.makeService();
      restarted.onProvidersUpdated(v1, { ready: true });
      expect(env.notices()).toHaveLength(0);

      // Sign out and sign back in with the same model
      restarted.onProvidersUpdated(v1, { ready: false });
      restarted.onProvidersUpdated(v1, { ready: true });
      expect(env.notices()).toHaveLength(0);
    } finally {
      await env.cleanup();
    }
  });

  it("auto-applies a new default on own sign-in and deduplicates Inbox messages", async () => {
    const v1 = [provider("codex", [model({ id: "m-1", isDefault: true })])];
    const v2 = [provider("codex", [model({ id: "m-1" }), model({ id: "m-2", isDefault: true })])];
    const env = createEnv(
      { providers: { orchestrator: { provider: "codex", followNewest: true } } },
      v1,
    );
    try {
      env.service.onProvidersUpdated(v1, { ready: true });
      expect(env.notices()).toHaveLength(0);

      env.setProviders(v2);
      env.service.onProvidersUpdated(v2, { ready: true });
      expect(env.notices()).toHaveLength(1);
      expect(env.notices()[0]?.modelUpdate).toMatchObject({
        role: "orchestrator",
        provider: "codex",
        fromModel: "m-1",
        toModel: "m-2",
        mode: "applied",
        canStay: true,
      });

      // Repeating same list posts no duplicate
      env.service.onProvidersUpdated(v2, { ready: true });
      expect(env.notices()).toHaveLength(1);
    } finally {
      await env.cleanup();
    }
  });

  it("follows a moving alias and hides Stay (409 on API) when provider lists only the alias", async () => {
    const v1 = [provider("claude", [model({ id: "line-a", resolvedId: "m-1", isDefault: true })])];
    const v2 = [provider("claude", [model({ id: "line-a", resolvedId: "m-2", isDefault: true })])];
    const env = createEnv(
      { providers: { pm: { provider: "claude", model: "line-a", followNewest: true } } },
      v1,
    );
    try {
      env.service.onProvidersUpdated(v1, { ready: true });
      env.setProviders(v2);
      env.service.onProvidersUpdated(v2, { ready: true });

      const notice = env.notices()[0];
      if (!notice) throw new Error("expected notice");
      expect(notice.modelUpdate).toMatchObject({
        fromModel: "m-1",
        toModel: "m-2",
        mode: "applied",
        canStay: false,
      });
      expect(notice.modelUpdate?.cannotStayReason).toContain("alias (line-a)");
      expect(() => env.service.respond(notice.id, { action: "stay" })).toThrowError(
        /alias \(line-a\)/,
      );
    } finally {
      await env.cleanup();
    }
  });

  it("does nothing when no default is given or the list cannot be read", async () => {
    const noDefault = [provider("codex", [model({ id: "m-1" }), model({ id: "m-2" })])];
    const unreadable = [provider("codex", [model({ id: "default", isDefault: true })])];
    const env = createEnv(
      { providers: { agent: { provider: "codex", followNewest: true } } },
      noDefault,
    );
    try {
      env.service.onProvidersUpdated(noDefault, { ready: true });
      expect(env.notices()).toHaveLength(0);
      expect(env.service.getState("agent", "codex")).toBeNull();

      env.setProviders(unreadable);
      env.service.onProvidersUpdated(unreadable, { ready: true });
      env.setProviders([provider("codex", [])]);
      env.service.onProvidersUpdated([provider("codex", [])], { ready: true });
      expect(env.notices()).toHaveLength(0);
    } finally {
      await env.cleanup();
    }
  });

  it("keeps the old model and posts a refusal when the profile refuses the new model", async () => {
    const v1 = [provider("claude", [model({ id: "m-1", isDefault: true })])];
    const v2 = [provider("claude", [model({ id: "m-1" }), model({ id: "m-2", isDefault: true })])];
    const env = createEnv(
      { providers: { agent: { provider: "claude", followNewest: true } } },
      v1,
      { refusal: (_p, m) => (m === "m-2" ? "Profile forbids m-2." : null) },
    );
    try {
      env.service.onProvidersUpdated(v1, { ready: true });
      env.setProviders(v2);
      env.service.onProvidersUpdated(v2, { ready: true });

      expect(env.service.getState("agent", "claude")?.trackedModel).toBe("m-1");
      expect(env.notices()[0]?.modelUpdate).toMatchObject({
        mode: "refused",
        fromModel: "m-1",
        toModel: "m-2",
        reason: "Profile forbids m-2.",
      });
    } finally {
      await env.cleanup();
    }
  });

  it("defers silently on a shared budget hold and refuses on a model-specific budget hold", async () => {
    const v1 = [provider("codex", [model({ id: "m-1", isDefault: true })])];
    const v2 = [provider("codex", [model({ id: "m-1" }), model({ id: "m-2", isDefault: true })])];
    let sharedSpent = true;
    let premiumSpent = false;
    const sharedHold: BudgetHold = {
      budgetId: "b-shared",
      periodStart: "2026-12-31",
      sessionId: null,
      spentUsd: 10,
      limitUsd: 10,
      reason: "Daily budget spent.",
    };
    const premiumHold: BudgetHold = {
      budgetId: "b-premium",
      periodStart: "2026-12-31",
      sessionId: null,
      spentUsd: 5,
      limitUsd: 5,
      reason: "Premium escalation limit reached for m-2.",
    };
    const env = createEnv({ providers: { agent: { provider: "codex", followNewest: true } } }, v1, {
      budgetHolds: ({ model: mod }) => {
        const holds: BudgetHold[] = [];
        if (sharedSpent) holds.push(sharedHold);
        if (premiumSpent && mod === "m-2") holds.push(premiumHold);
        return holds;
      },
    });
    try {
      env.service.onProvidersUpdated(v1, { ready: true });
      env.setProviders(v2);
      env.service.onProvidersUpdated(v2, { ready: true });

      // Shared budget spent for both -> NO message, deferred
      expect(env.notices()).toHaveLength(0);
      expect(env.service.getState("agent", "codex")?.deferredByBudget).toBe(true);
      expect(env.service.getState("agent", "codex")?.trackedModel).toBe("m-1");

      // Shared frees up, but model-specific premium hold refuses only m-2 -> refusal message
      sharedSpent = false;
      premiumSpent = true;
      env.service.onBudgetChanged();
      expect(env.notices()).toHaveLength(1);
      expect(env.notices()[0]?.modelUpdate).toMatchObject({
        mode: "refused",
        fromModel: "m-1",
        toModel: "m-2",
        reason: "Premium escalation limit reached for m-2.",
      });
      expect(env.service.getState("agent", "codex")?.trackedModel).toBe("m-1");

      // Premium frees up -> applies automatically
      premiumSpent = false;
      env.service.onProvidersUpdated(v2, { ready: true });
      env.service.evaluateRole("agent", "codex", v2[0]?.models ?? []);
      expect(env.service.getState("agent", "codex")?.trackedModel).toBe("m-2");
    } finally {
      await env.cleanup();
    }
  });

  it("only offers on API-key billing and accepts switch explicitly", async () => {
    const v1 = [provider("codex", [model({ id: "m-1", isDefault: true })])];
    const v2 = [provider("codex", [model({ id: "m-1" }), model({ id: "m-2", isDefault: true })])];
    const env = createEnv({ providers: { agent: { provider: "codex", followNewest: true } } }, v1, {
      authMethod: () => "api-key",
    });
    try {
      env.service.onProvidersUpdated(v1, { ready: true });
      env.setProviders(v2);
      env.service.onProvidersUpdated(v2, { ready: true });

      expect(env.service.getState("agent", "codex")?.trackedModel).toBe("m-1");
      const notice = env.notices()[0];
      if (!notice) throw new Error("expected notice");
      expect(notice.modelUpdate).toMatchObject({ mode: "offered", source: "api", toModel: "m-2" });

      env.service.respond(notice.id, { action: "switch" });
      expect(env.service.getState("agent", "codex")?.trackedModel).toBe("m-2");
      expect(env.notices()).toHaveLength(0);
    } finally {
      await env.cleanup();
    }
  });

  it("only offers when moving from free to paid or unknown cost on an own sign-in", async () => {
    const v1 = [provider("opencode", [model({ id: "m-free-1", isDefault: true, cost: "free" })])];
    const vFree2 = [
      provider("opencode", [
        model({ id: "m-free-1", cost: "free" }),
        model({ id: "m-free-2", isDefault: true, cost: "free" }),
      ]),
    ];
    const vPaid = [
      provider("opencode", [
        model({ id: "m-free-2", cost: "free" }),
        model({ id: "m-paid", isDefault: true, cost: "paid" }),
      ]),
    ];
    const vUnknown = [
      provider("opencode", [
        model({ id: "m-free-2", cost: "free" }),
        model({ id: "m-unknown", isDefault: true }),
      ]),
    ];
    const env = createEnv(
      { providers: { agent: { provider: "opencode", followNewest: true } } },
      v1,
      { authMethod: () => "credentials" },
    );
    try {
      env.service.onProvidersUpdated(v1, { ready: true });
      // free -> free auto-follows
      env.setProviders(vFree2);
      env.service.onProvidersUpdated(vFree2, { ready: true });
      expect(env.service.getState("agent", "opencode")?.trackedModel).toBe("m-free-2");
      expect(env.notices()[0]?.modelUpdate?.mode).toBe("applied");

      // free -> paid only offers
      env.setProviders(vPaid);
      env.service.onProvidersUpdated(vPaid, { ready: true });
      expect(env.service.getState("agent", "opencode")?.trackedModel).toBe("m-free-2");
      expect(env.notices()[0]?.modelUpdate).toMatchObject({ mode: "offered", toModel: "m-paid" });

      // free -> unknown only offers
      env.setProviders(vUnknown);
      env.service.onProvidersUpdated(vUnknown, { ready: true });
      expect(env.service.getState("agent", "opencode")?.trackedModel).toBe("m-free-2");
      expect(env.notices()[0]?.modelUpdate).toMatchObject({
        mode: "offered",
        toModel: "m-unknown",
      });
    } finally {
      await env.cleanup();
    }
  });

  it("pins the old model on Stay and moves on when a model disappears (not for hand-picked)", async () => {
    const v1 = [provider("codex", [model({ id: "m-1", isDefault: true })])];
    const v2 = [provider("codex", [model({ id: "m-1" }), model({ id: "m-2", isDefault: true })])];
    const vGone = [provider("codex", [model({ id: "m-3", isDefault: true })])];
    const env = createEnv({ providers: { agent: { provider: "codex", followNewest: true } } }, v1);
    try {
      env.service.onProvidersUpdated(v1, { ready: true });
      env.setProviders(v2);
      env.service.onProvidersUpdated(v2, { ready: true });
      const notice = env.notices()[0];
      if (!notice) throw new Error("expected notice");
      env.service.respond(notice.id, { action: "stay" });
      expect(env.getSettings().providers.agent).toMatchObject({
        provider: "codex",
        model: "m-1",
        followNewest: false,
      });
      expect(env.settingsChanged).toHaveBeenCalledTimes(1);

      // Hand-picked stays untouched when m-1 disappears
      env.setProviders(vGone);
      env.service.onProvidersUpdated(vGone, { ready: true });
      expect(env.getSettings().providers.agent.model).toBe("m-1");

      // Turn followNewest back on via baseline m-2, then m-2 disappears -> moves to m-3
      env.setSettings(
        Settings.parse({
          ...env.getSettings(),
          providers: {
            ...env.getSettings().providers,
            agent: { provider: "codex", model: null, effort: null, followNewest: true },
          },
        }),
      );
      env.setProviders(v2);
      env.service.evaluateRole("agent", "codex", v2[0]?.models ?? [], { isFirstEnable: true });
      expect(env.service.getState("agent", "codex")?.trackedModel).toBe("m-2");

      env.setProviders(vGone);
      env.service.onProvidersUpdated(vGone, { ready: true });
      expect(env.service.getState("agent", "codex")?.trackedModel).toBe("m-3");
      expect(env.notices()[0]?.modelUpdate).toMatchObject({
        mode: "applied",
        fromModel: "m-2",
        toModel: "m-3",
        canStay: false,
      });
    } finally {
      await env.cleanup();
    }
  });

  it("uses the target runner's own model list for WSL/SSH and falls back to last working model", async () => {
    const localNew = [model({ id: "m-1" }), model({ id: "m-2", isDefault: true })];
    const remoteOld = [model({ id: "m-1", isDefault: true })];
    const remoteUnreadable = [model({ id: "default", isDefault: true })];
    const env = createEnv({ providers: { agent: { provider: "codex", followNewest: true } } }, [
      provider("codex", localNew),
    ]);
    try {
      env.service.recordWorkingModel("agent", "codex", "ssh-1", "m-1");
      env.service.onProvidersUpdated([provider("codex", localNew)], {
        targetKey: "local",
        ready: true,
      });
      // Remote target with older CLI must resolve m-1, never local's m-2
      const remoteResolved = env.service.guardLaunchModel({
        role: "agent",
        provider: "codex",
        models: remoteOld,
        targetKey: "ssh-1",
        currentModel: "m-2",
      });
      expect(remoteResolved).toBe("m-1");

      // Unreadable remote list falls back to last working model on that target
      const unreadableFallback = env.service.guardLaunchModel({
        role: "agent",
        provider: "codex",
        models: remoteUnreadable,
        targetKey: "ssh-1",
        currentModel: "m-2",
      });
      expect(unreadableFallback).toBe("m-1");
    } finally {
      await env.cleanup();
    }
  });

  it("keeps running sessions on their model while new sessions start on the newest", async () => {
    const v1 = [provider("codex", [model({ id: "m-1", isDefault: true })])];
    const v2 = [provider("codex", [model({ id: "m-1" }), model({ id: "m-2", isDefault: true })])];
    const env = createEnv({ providers: { agent: { provider: "codex", followNewest: true } } }, v1);
    try {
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
        runner: {
          providers: () =>
            env.service.getState("agent", "codex")?.trackedModel === "m-2" ? v2 : v1,
          isConnected: () => true,
        },
        settings: { get: () => env.getSettings() },
        newestModel: env.service,
        launcher: { launch: vi.fn(async () => {}) },
      } as unknown as SessionServiceDeps);

      const first = await sessions.start(
        StartSessionRequest.parse({ projectId: "p1", purpose: "First run" }),
      );
      if (first.status !== "started") throw new Error(first.status);
      expect(repo.get(first.sessionId).model).toBe("m-1");

      env.setProviders(v2);
      env.service.onProvidersUpdated(v2, { ready: true });

      // Running session keeps m-1
      expect(repo.get(first.sessionId).model).toBe("m-1");

      const second = await sessions.start(
        StartSessionRequest.parse({ projectId: "p1", purpose: "Second run" }),
      );
      if (second.status !== "started") throw new Error(second.status);
      expect(repo.get(second.sessionId).model).toBe("m-2");
    } finally {
      await env.cleanup();
    }
  });
});
