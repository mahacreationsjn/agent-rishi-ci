import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Project, RepoHealthReport } from "@agent-rishi/contracts";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db/client";
import { checkpoints, inboxItems } from "../src/db/schema";
import { EventStore } from "../src/events/store";
import { RECHECK_COOLDOWN_MS, StartupHealthService } from "../src/services/projects/startup-health";
import type { RunnerPort } from "../src/services/runner-port";
import { SessionRecovery } from "../src/services/sessions/recovery";
import { SessionRepo } from "../src/services/sessions/repo";
import { WorkbenchService } from "../src/services/workbench/workbench-service";
import { sampleSession } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0).reverse()) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function setupDb() {
  const home = mkdtempSync(join(tmpdir(), "agent-rishi-health-srv-"));
  dirs.push(home);
  const database = openDatabase(join(home, "test.db"));
  const store = new EventStore(database.db);
  const repo = new SessionRepo(database.db, store);
  return { home, database, store, repo };
}

function fakeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "proj-1",
    name: "Demo",
    slug: "demo",
    path: "/repos/demo",
    kind: "local",
    isGitRepo: true,
    defaultBranch: "main",
    github: null,
    autonomy: "manual",
    execution: null,
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
    ...overrides,
  } as Project;
}

function fakeRunner(report: RepoHealthReport): RunnerPort {
  return {
    remote: false,
    runnerId: () => "home",
    isConnected: () => true,
    waitForConnection: async () => true,
    providers: () => [],
    request: vi.fn(async (cmd: { name: string }) => {
      if (cmd.name === "git.checkHealth") return report;
      if (cmd.name === "checkpoint.restoreFiles") return { restored: ["a.txt"], deleted: [] };
      throw new Error(`unexpected command ${cmd.name}`);
    }),
  } as unknown as RunnerPort;
}

const CLEAN_REPORT: RepoHealthReport = {
  repoPath: "/repos/demo",
  ok: true,
  checkedRefs: 3,
  checkedWorktrees: 1,
  damagedOwnRefs: [],
  damagedUserItems: [],
  damagedWorktrees: [],
  fetchAfterRepair: "not_run",
  fetchError: null,
  durationMs: 4,
};

describe("StartupHealthService and lost checkpoints", () => {
  it("posts no Inbox message when everything is healthy", async () => {
    const { home, database, store } = setupDb();
    const health = new StartupHealthService({
      db: database.db,
      store,
      projects: { list: () => [fakeProject()] },
      home,
      uncleanShutdown: true,
    });
    await health.checkRunner("home", fakeRunner(CLEAN_REPORT));
    const item = health.publishSummary("home", { resumed: [], interrupted: [] });
    expect(item).toBeNull();
    expect(database.db.select().from(inboxItems).all()).toEqual([]);
    database.close();
  });

  it("marks repaired checkpoint lost, offers the previous one on undo, and posts one Inbox summary", async () => {
    const { home, database, store, repo } = setupDb();
    const session = {
      ...sampleSession,
      id: "sess-1",
      projectId: "proj-1",
      scope: { projectId: "proj-1" },
      title: "Fix bug",
      purpose: "work",
      role: "agent" as const,
      status: "idle" as const,
      provider: "fake",
      model: null,
      cwd: "/repos/demo",
      worktreePath: "/wt/sess-1",
      branch: "agent-rishi/fix",
      baseBranch: "main",
      resumeToken: "tok",
    };
    repo.create(session, {
      workspaceMode: "worktree",
      workspaceFallback: null,
      forced: null,
      queuedBehind: [],
    });
    store.append([
      {
        type: "checkpoint.created",
        sessionId: session.id,
        payload: {
          checkpoint: {
            sessionId: session.id,
            index: 0,
            ref: "refs/agent-rishi/checkpoints/sess-1/0",
            commit: "commit-0",
            turnId: null,
            createdAt: "2027-01-01T00:00:00.000Z",
          },
        },
      },
      {
        type: "checkpoint.created",
        sessionId: session.id,
        payload: {
          checkpoint: {
            sessionId: session.id,
            index: 1,
            ref: "refs/agent-rishi/checkpoints/sess-1/1",
            commit: "commit-1",
            turnId: "t1",
            createdAt: "2027-01-01T00:01:00.000Z",
          },
        },
      },
      {
        type: "checkpoint.created",
        sessionId: session.id,
        payload: {
          checkpoint: {
            sessionId: session.id,
            index: 2,
            ref: "refs/agent-rishi/checkpoints/sess-1/2",
            commit: "commit-2",
            turnId: "t2",
            createdAt: "2027-01-01T00:02:00.000Z",
          },
        },
      },
    ]);

    const runner = fakeRunner({
      ...CLEAN_REPORT,
      ok: false,
      damagedOwnRefs: [
        {
          ref: "refs/agent-rishi/checkpoints/sess-1/1",
          reason: "empty",
          detail: "ref file is 0 bytes",
          movedTo: `${home}/quarantine/git-refs/abc/t/refs/agent-rishi/checkpoints/sess-1/1`,
        },
      ],
      fetchAfterRepair: "ok",
    });

    const health = new StartupHealthService({
      db: database.db,
      store,
      projects: { list: () => [fakeProject()] },
      home,
      uncleanShutdown: true,
      bootId: "boot-1",
    });
    await health.checkRunner("home", runner);
    const inbox = health.publishSummary("home", { resumed: ["sess-1"], interrupted: [] });
    expect(inbox).not.toBeNull();
    expect(inbox?.body).toContain("Repaired 1 Agent Rishi ref");
    expect(inbox?.body).toContain("Resumed 1 session");
    expect(database.db.select().from(inboxItems).all()).toHaveLength(1);

    // Checkpoint 1 is marked lost in DB.
    const row1 = database.db
      .select()
      .from(checkpoints)
      .where(eq(checkpoints.ref, "refs/agent-rishi/checkpoints/sess-1/1"))
      .get();
    expect(row1?.lostAt).toBeTruthy();
    expect(row1?.lostReason).toContain("empty");

    // Diff for lost turn reports lostReason; restore for t2 skips lost checkpoint 1 and uses 0!
    const workbench = new WorkbenchService({
      db: database.db,
      repo,
      runner,
    });
    const diff = await workbench.diff(session.id, { kind: "turn", turnId: "t1" });
    expect(diff.files).toEqual([]);
    expect(diff.lostReason).toContain("empty");
    expect(diff.turns.find((t) => t.id === "t1")?.lost).toBe(true);

    const restored = await workbench.restore(session.id, { turnId: "t2" });
    expect(restored.index).toBe(0);
    await expect(workbench.restore(session.id, { index: 1 })).rejects.toMatchObject({
      code: "checkpoint_lost",
    });

    // Second start in a row with clean repo posts NO Inbox message.
    const health2 = new StartupHealthService({
      db: database.db,
      store,
      projects: { list: () => [fakeProject()] },
      home,
      uncleanShutdown: false,
      bootId: "boot-2",
    });
    await health2.checkRunner("home", fakeRunner(CLEAN_REPORT));
    expect(health2.publishSummary("home", { resumed: [], interrupted: [] })).toBeNull();
    expect(database.db.select().from(inboxItems).all()).toHaveLength(1);
    database.close();
  });

  it("blocks new work in projects with damaged user refs and reports inspect commands", async () => {
    const { home, database, store } = setupDb();
    const runner = fakeRunner({
      ...CLEAN_REPORT,
      ok: false,
      damagedUserItems: [
        {
          kind: "branch",
          name: "refs/heads/main",
          reason: "empty",
          detail: "ref file is 0 bytes",
          inspectCommand: "git show-ref --verify refs/heads/main; git fsck --full",
        },
      ],
    });
    const health = new StartupHealthService({
      db: database.db,
      store,
      projects: { list: () => [fakeProject()] },
      home,
      uncleanShutdown: true,
    });
    await health.checkRunner("home", runner);
    expect(health.damagedMessage("proj-1")).toContain("refs/heads/main");
    expect(health.damagedMessage("proj-1")).toContain("git show-ref --verify refs/heads/main");
    const inbox = health.publishSummary("home");
    expect(inbox?.priority).toBe("high");
    expect(inbox?.notify).toBe("failure");
    expect(inbox?.body).toContain("left untouched");
    database.close();
  });

  it("reports a session cut off mid-turn as resumed without touching uncommitted files or revise rounds", async () => {
    const { home, database, store, repo } = setupDb();
    const session = {
      ...sampleSession,
      id: "sess-cut",
      projectId: "proj-1",
      scope: { projectId: "proj-1" },
      title: "Builder task",
      purpose: "work",
      role: "agent" as const,
      status: "running" as const,
      provider: "fake",
      model: null,
      cwd: home,
      worktreePath: home,
      branch: "agent-rishi/cut",
      baseBranch: "main",
      resumeToken: "resume-123",
    };
    repo.create(session, {
      workspaceMode: "worktree",
      workspaceFallback: null,
      forced: null,
      queuedBehind: [],
    });

    const continueAfterRestart = vi.fn(async () => undefined);
    const runner = {
      remote: false,
      runnerId: () => "home",
      isConnected: () => true,
      waitForConnection: async () => true,
      providers: () => [
        {
          id: "fake",
          displayName: "Fake",
          capabilities: { resume: true },
        },
      ],
      request: vi.fn(async (cmd: { name: string }) => {
        if (cmd.name === "runner.status") {
          return {
            sessions: [],
            ptys: [],
            journal: { lastSeq: 0, unacked: 0 },
            draining: false,
          };
        }
        if (cmd.name === "git.checkHealth") return CLEAN_REPORT;
        throw new Error(`unexpected ${cmd.name}`);
      }),
    } as unknown as RunnerPort;

    const recovery = new SessionRecovery({
      runner,
      repo,
      sessions: {
        launching: new Set(),
        isDelivering: () => false,
        sessionsWithQueuedMessages: () => [],
        releaseOutboxes: () => undefined,
        flushOutbox: async () => undefined,
        continueAfterRestart,
      } as never,
      launcher: { fail: vi.fn() } as never,
    });
    await recovery.onRunnerReady();
    expect(continueAfterRestart).toHaveBeenCalledWith(
      "sess-cut",
      expect.stringContaining("interrupted by an Agent Rishi restart"),
    );
    const summary = recovery.lastSummary();
    expect(summary).toEqual({ resumed: ["sess-cut"], interrupted: [] });

    const health = new StartupHealthService({
      db: database.db,
      store,
      projects: { list: () => [fakeProject()] },
      home,
      uncleanShutdown: true,
    });
    await health.checkRunner("home", runner);
    const item = health.publishSummary("home", summary);
    expect(item?.body).toContain("Resumed 1 session");
    expect(item?.body).toContain("uncommitted files were kept");
    database.close();
  });

  it("re-checks a damaged project read-only after 30 s and lifts the block once healthy", async () => {
    const { home, database, store } = setupDb();
    let clock = Date.parse("2027-01-01T00:00:00.000Z");
    const calls: Array<{ name: string; repair?: boolean; fetchAfterRepair?: boolean }> = [];
    const damagedReport: RepoHealthReport = {
      ...CLEAN_REPORT,
      ok: false,
      damagedUserItems: [
        {
          kind: "branch",
          name: "refs/heads/main",
          reason: "empty",
          detail: "ref file is 0 bytes",
          inspectCommand: "git show-ref --verify refs/heads/main; git fsck --full",
        },
      ],
    };
    let current = damagedReport;
    const runner = {
      remote: false,
      runnerId: () => "home",
      isConnected: () => true,
      waitForConnection: async () => true,
      providers: () => [],
      request: vi.fn(
        async (cmd: { name: string; repair?: boolean; fetchAfterRepair?: boolean }) => {
          calls.push(cmd);
          return current;
        },
      ),
    } as unknown as RunnerPort;

    const health = new StartupHealthService({
      db: database.db,
      store,
      projects: { list: () => [fakeProject()] },
      home,
      uncleanShutdown: true,
      now: () => new Date(clock),
    });
    await health.checkRunner("home", runner);
    expect(calls).toHaveLength(1);

    // Within 30 s: refuses without re-checking.
    clock += RECHECK_COOLDOWN_MS - 1_000;
    expect(await health.checkRepoDamaged("proj-1", runner)).toContain("refs/heads/main");
    expect(calls).toHaveLength(1);

    // After 30 s while still damaged: re-checks read-only and stays blocked.
    clock += 1_000;
    expect(await health.checkRepoDamaged("proj-1", runner)).toContain("refs/heads/main");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ repair: false, fetchAfterRepair: false });

    // Repair happens; within next 30 s still cached, after 30 s block is lifted automatically.
    current = CLEAN_REPORT;
    clock += RECHECK_COOLDOWN_MS;
    expect(await health.checkRepoDamaged("proj-1", runner)).toBeNull();
    expect(calls).toHaveLength(3);
    expect(calls[2]).toMatchObject({ repair: false, fetchAfterRepair: false });
    expect(health.damagedProject("proj-1")).toBeUndefined();
    database.close();
  });

  it("reports a damaged worktree without blocking new work in the project", async () => {
    const { home, database, store } = setupDb();
    const runner = fakeRunner({
      ...CLEAN_REPORT,
      ok: false,
      damagedWorktrees: [
        {
          path: "/wt/old-wt",
          emptyFiles: ["index"],
          managed: true,
        },
      ],
    });
    const health = new StartupHealthService({
      db: database.db,
      store,
      projects: { list: () => [fakeProject()] },
      home,
      uncleanShutdown: true,
    });
    await health.checkRunner("home", runner);
    expect(health.damagedProject("proj-1")).toBeUndefined();
    expect(health.damagedMessage("proj-1")).toBeNull();
    expect(await health.checkRepoDamaged("proj-1", runner)).toBeNull();
    const inbox = health.publishSummary("home");
    expect(inbox).not.toBeNull();
    expect(inbox?.body).toContain("/wt/old-wt");
    expect(inbox?.body).toContain("empty: index");
    database.close();
  });

  it("posts no summary on a clean restart and only once per runner after an unclean stop", async () => {
    const { home, database, store } = setupDb();
    const cleanStart = new StartupHealthService({
      db: database.db,
      store,
      projects: { list: () => [fakeProject()] },
      home,
      uncleanShutdown: false,
      bootId: "clean-boot",
    });
    expect(cleanStart.publishSummary("home", { resumed: ["sess-1"], interrupted: [] })).toBeNull();
    expect(database.db.select().from(inboxItems).all()).toEqual([]);

    const uncleanStart = new StartupHealthService({
      db: database.db,
      store,
      projects: { list: () => [fakeProject()] },
      home,
      uncleanShutdown: true,
      bootId: "unclean-boot",
    });
    const first = uncleanStart.publishSummary("home", { resumed: ["sess-1"], interrupted: [] });
    const second = uncleanStart.publishSummary("home", { resumed: ["sess-2"], interrupted: [] });
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    expect(database.db.select().from(inboxItems).all()).toHaveLength(1);
    database.close();
  });
});
