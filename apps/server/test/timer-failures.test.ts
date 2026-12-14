import type { RawEventEnvelope } from "@agent-rishi/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WsHub } from "../src/realtime/hub";
import { AutomationSources } from "../src/services/automations/sources";
import { safely } from "../src/services/errors";
import { GithubSync } from "../src/services/github/sync";
import { PmAsks } from "../src/services/orchestration/asks";
import { Reminders } from "../src/services/orchestration/reminders";
import { AutoRetry } from "../src/services/sessions/auto-retry";
import { UnwatchedApprovals } from "../src/services/sessions/unwatched-approvals";
import { PlanningService } from "../src/services/teams/planning-service";
import { TeamService } from "../src/services/teams/team-service";
import { UsageService } from "../src/services/usage/usage-service";
import { VideoQueueDriver } from "../src/services/videos/queue-driver";
import { createGithubEnv } from "./support/github-env";

/**
 * Work a timer starts has no caller to catch what it throws, and an error nobody catches stops
 * the server. Each of these reads the database or a file, which can fail for a moment (a full
 * disk): it must log that, and look again at its next turn.
 */

const fail = (): never => {
  throw new Error("disk full");
};
/** A database whose every read fails. */
const brokenDb = { select: fail };

let log: string[];
let listeners: ((events: RawEventEnvelope[]) => void)[];
const deps = () => ({
  db: brokenDb,
  store: {
    subscribe: (listener: (events: RawEventEnvelope[]) => void) => {
      listeners.push(listener);
      return () => undefined;
    },
    headSeq: () => 0,
    listAfter: () => [],
  },
  log: (message: string) => log.push(message),
});

beforeEach(() => {
  vi.useFakeTimers();
  log = [];
  listeners = [];
});
afterEach(() => {
  vi.useRealTimers();
});

it("says why a database read failed, not only which query", () => {
  const work = () => {
    throw new Error("Failed query: select 1", { cause: new Error("disk I/O error") });
  };
  expect(safely("team runs", (message) => log.push(message), work)).toBe(false);
  expect(log).toEqual(["team runs: Failed query: select 1 (disk I/O error)"]);
});

it("keeps looking at team runs", async () => {
  const teams = new TeamService(deps() as never);
  teams.start();
  vi.advanceTimersByTime(9_000);
  await teams.stop();
  expect(log).toEqual(Array(3).fill("team runs: disk full"));
});

it("keeps looking at planning runs", async () => {
  const planning = new PlanningService(deps() as never);
  planning.start();
  vi.advanceTimersByTime(60_000);
  await planning.stop();
  expect(log.length).toBeGreaterThan(1);
  expect(new Set(log)).toEqual(new Set(["planning runs: disk full"]));
});

it("keeps polling GitHub", () => {
  const sync = new GithubSync({ ...deps(), projects: fail, tickMs: 1_000 } as never);
  sync.start();
  vi.advanceTimersByTime(2_500);
  sync.stop();
  expect(log).toEqual(Array(3).fill("github sync: disk full"));
});

it("keeps rescanning automation files", () => {
  const projects = vi.fn(() => [] as never[]);
  const sources = new AutomationSources({
    ...deps(),
    db: { select: () => ({ from: () => ({ where: () => ({ all: () => [] }), all: () => [] }) }) },
    projects: { list: projects },
    globalDir: "/nowhere/automations",
    rescanMs: 1_000,
  } as never);
  sources.start();
  log = [];
  projects.mockImplementation(fail);
  vi.advanceTimersByTime(2_500);
  sources.stop();
  expect(log).toEqual(Array(2).fill("automations: reload failed: disk full"));
});

it("reads the video queue again after it could not", async () => {
  const jobs = vi.fn<() => never[]>(fail);
  const advance = vi.fn(async () => undefined);
  const driver = new VideoQueueDriver({
    jobs,
    now: Date.now,
    advance,
    retry: () => undefined,
    log: (message: string) => log.push(message),
  } as never);
  driver.start();
  expect(log).toEqual(["video: queue: disk full"]);
  jobs.mockImplementation(
    () => (advance.mock.calls.length ? [] : [{ jobId: "v1", nextAt: 0 }]) as never[],
  );
  await vi.advanceTimersByTimeAsync(31_000);
  await driver.stop();
  expect(advance).toHaveBeenCalledOnce();
});

it("looks for due wake-ups again after it could not", () => {
  let broken = true;
  const request = vi.fn();
  const reminders = new Reminders({
    notices: {
      heldBack: (due: boolean) =>
        broken ? fail() : due ? [{ id: "n1", target: "orchestrator", projectId: null }] : [],
    },
    wakes: { request },
    log: (message: string) => log.push(message),
  } as never);
  reminders.start();
  broken = false;
  vi.advanceTimersByTime(61_000);
  reminders.dispose();
  expect(log[0]).toBe("orchestration wake-ups: disk full");
  expect(request).toHaveBeenCalledOnce();
});

it("logs an unwatched approval it could not look up", async () => {
  const approvals = new UnwatchedApprovals({
    ...deps(),
    inbox: { list: () => [] },
    repo: { find: fail },
  } as never);
  approvals.start();
  const item = { id: "i1", kind: "approval", status: "open", sessionId: "s1", requestId: "r1" };
  for (const listener of listeners)
    listener([{ type: "inbox.created", payload: { item } } as unknown as RawEventEnvelope]);
  await vi.advanceTimersByTimeAsync(10);
  approvals.stop();
  expect(log).toEqual(["approvals: i1: disk full"]);
});

it("logs the failed turns it could not pick up after a restart", () => {
  const retry = new AutoRetry({ ...deps(), repo: { list: fail } } as never);
  retry.start();
  vi.advanceTimersByTime(10);
  retry.stop();
  expect(log).toEqual(["auto-retry after a restart: disk full"]);
});

it("logs a late answer it could not pass on", () => {
  const asks = new PmAsks({ ...deps(), session: () => undefined, onLateReply: fail } as never);
  const target = { pmSessionId: "pm", projectId: "p", fromSessionId: null };
  asks.register("ask-1", target, { detached: true });
  expect(asks.answer("ask-1", "Done")).toBe(true);
  vi.advanceTimersByTime(10);
  expect(log).toEqual(["orchestration: answer to ask-1: disk full"]);
});

it("closes a client it could not send updates to, so it reconnects and catches up", () => {
  const d = deps();
  const hub = new WsHub(d.store as never, d.db as never, () => ({}) as never, {
    log: d.log,
  } as never);
  const ws = { readyState: 1, send: vi.fn(), close: vi.fn() };
  const handlers = hub.handlers();
  handlers.onOpen?.({} as never, ws as never);
  const client = [
    ...(hub as unknown as { clients: Set<{ watches: Map<string, unknown> }> }).clients,
  ][0];
  client?.watches.set("s1", {
    threadIds: undefined,
    dirty: {
      session: true,
      threads: new Set(["t"]),
      turns: new Set(["u"]),
      items: new Set(["i"]),
      seq: 1,
    },
  });
  for (const listener of listeners)
    listener([
      {
        type: "agent.turn.started",
        sessionId: "s1",
        seq: 1,
        payload: { type: "turn.started", threadId: "t", turnId: "u" },
      } as never,
    ]);
  vi.advanceTimersByTime(100);
  hub.close();
  expect(log).toEqual(["realtime: disk full"]);
  expect(ws.close).toHaveBeenCalledWith(1011, "updates failed");
});

it("keeps watching for a new budget day", () => {
  const env = createGithubEnv();
  const usage = new UsageService({
    ...deps(),
    db: env.db.db,
    settingsFile: "/nowhere/usage.json",
  } as never);
  const days = ["2026-12-14", "2026-12-15"];
  vi.spyOn(usage, "today").mockImplementation(() => days.shift() ?? fail());
  Object.assign(usage, { enforced: () => true, reconcileQuietly: () => undefined });
  usage.setReleaseHook?.({ onReleaseDue: fail } as never);
  usage.start();
  vi.advanceTimersByTime(24 * 60 * 60_000);
  usage.stop();
  env.close();
  expect(log.some((line) => line.startsWith("usage: new day: "))).toBe(true);
});
