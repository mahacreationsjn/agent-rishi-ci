import { defaultSettings } from "@agent-rishi/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { McpTokenStore } from "../src/mcp/tokens";
import { CronScheduler, type SchedulerDeps } from "../src/services/automations/scheduler";
import { SessionLifecycle } from "../src/services/sessions/lifecycle";
import { type RecoveryDeps, SessionRecovery } from "../src/services/sessions/recovery";
import type { SessionService } from "../src/services/sessions/session-service";
import type { UtilityService } from "../src/services/utility";
import type { SettingsStore } from "../src/settings-store";
import { until } from "./support/checks-env";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

let env: GithubEnv;
beforeEach(() => {
  env = createGithubEnv();
});
afterEach(() => env.close());

// Nobody waits for any of this work: a rejection left alone would stop the server.

it("logs a scheduler pass that fails and arms the next one", async () => {
  const log: string[] = [];
  const scheduler = new CronScheduler({
    store: { all: () => [] },
    pairs: () => {
      throw new Error("unreadable automation");
    },
    now: () => new Date(),
    log: (message: string) => log.push(message),
  } as unknown as SchedulerDeps);
  const refresh = vi.spyOn(scheduler, "refresh").mockReturnValue();
  scheduler.start();
  refresh.mockRestore();
  await scheduler.tick();
  scheduler.stop();
  expect(log).toEqual(["automations: schedule: unreadable automation"]);
});

it("logs a recovery that fails, and lets queued work through", async () => {
  const log: string[] = [];
  let paused = false;
  const recovery = new SessionRecovery({
    repo: {
      list: () => {
        throw new Error("unreadable session");
      },
    },
    sessions: {
      beginRecovery: () => {
        paused = true;
        return () => {
          paused = false;
        };
      },
    },
    runner: {},
    log: (message: string) => log.push(message),
  } as unknown as RecoveryDeps);
  await recovery.onRunnerReady();
  expect(log).toEqual(["recovery: unreadable session"]);
  expect(paused).toBe(false);
});

it("logs a queued start and a queue delivery that fail", async () => {
  const log: string[] = [];
  const lifecycle = new SessionLifecycle({
    db: env.db.db,
    store: env.store,
    repo: env.repo,
    sessions: {
      hasOutbox: () => true,
      flushOutbox: async () => {
        throw new Error("delivery broke");
      },
      startQueued: async () => {
        throw new Error("start broke");
      },
    } as unknown as SessionService,
    settings: { get: () => defaultSettings() } as unknown as SettingsStore,
    utility: {} as UtilityService,
    tokens: { revokeSession: () => undefined } as unknown as McpTokenStore,
    log: (message) => log.push(message),
  });
  lifecycle.start();
  const idle = env.addSession({ status: "idle" });
  const queued = env.addSession({ status: "queued" });
  await until(() => log.length >= 2);
  lifecycle.stop();
  expect(log).toContain(`queue of session ${idle.id}: delivery broke`);
  expect(log).toContain(`start of session ${queued.id}: start broke`);
});
