import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Project, ProviderInfo, type RunnerCommand, type Session } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import { ensureHome } from "../src/paths";
import { RunnerCommandError } from "../src/runner/client";
import { createServices } from "../src/services/container";
import type { RunnerPort } from "../src/services/runner-port";
import { MemorySecretStore } from "../src/services/secrets";
import { recordDispatched } from "../src/services/sessions/reconcile";
import { CUT_OFF_START } from "../src/services/sessions/recovery";
import { SettingsStore } from "../src/settings-store";
import { sampleSession } from "./helpers";
import { FakeFactoryGithub } from "./support/fake-factory-github";
import { removeTree } from "./support/remove-tree";

/**
 * Sessions whose start was on its way when Agent Rishi stopped: none may be left waiting for
 * something that never comes, or be said to carry on by itself when it won't.
 */
const AT = "2026-12-29T06:15:00.000Z";
const provider = ProviderInfo.parse({
  id: "fake",
  displayName: "Fake",
  models: [{ id: "fake-1", label: "Fake", isDefault: true }],
  capabilities: {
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
  },
});

let dir: string;
let database: Database;
let services: ReturnType<typeof createServices>;
let calls: RunnerCommand[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-lost-start-"));
  const paths = ensureHome(dir);
  const path = join(dir, "repo");
  mkdirSync(path);
  database = openDatabase(paths.db);
  const store = new EventStore(database.db);
  calls = [];
  const hosted = new Set<string>();
  const runner = {
    isConnected: () => true,
    waitForConnection: async () => true,
    instanceId: () => "after-the-restart",
    runnerId: () => null,
    apiConnections: () => true,
    mcpProxyUrl: () => null,
    providers: () => [provider],
    request: async (cmd: RunnerCommand) => {
      calls.push(cmd);
      if (cmd.name === "runner.status") {
        return { sessions: [...hosted].map((sessionId) => ({ sessionId })) };
      }
      if (cmd.name === "operation.status") return { found: false, instanceId: "after-the-restart" };
      if (cmd.name === "session.send" && !hosted.has(cmd.sessionId)) {
        throw new RunnerCommandError("unknown_session", "No session");
      }
      if (cmd.name === "session.start") {
        hosted.add(cmd.sessionId);
        return { resumeToken: `rt-${cmd.sessionId}` };
      }
      return {};
    },
  } as unknown as RunnerPort;
  services = createServices({
    db: database.db,
    store,
    settings: new SettingsStore(paths.settings),
    paths,
    runner,
    secrets: new MemorySecretStore(),
    factory: { github: new FakeFactoryGithub() },
  });
  const project = Project.parse({
    id: "p1",
    kind: "local",
    name: "Shop",
    slug: "shop",
    path,
    defaultBranch: "main",
    isGitRepo: true,
    defaultProvider: null,
    autonomy: "auto",
    timezone: null,
    archivedAt: null,
    createdAt: AT,
    updatedAt: AT,
  });
  store.append([{ type: "project.created", sessionId: null, payload: { project } }]);
});

afterEach(async () => {
  services.lifecycle.stop();
  await services.budgetRelease.stop();
  await new Promise((r) => setImmediate(r));
  database.close();
  await removeTree(dir);
});

function session(extra: Partial<Session>): Session {
  const s: Session = {
    ...sampleSession,
    id: "s1",
    projectId: "p1",
    scope: { projectId: "p1" },
    provider: "fake",
    model: "fake-1",
    status: "starting",
    cwd: join(dir, "repo"),
    worktreePath: null,
    resumeToken: "rt-before",
    archivedAt: null,
    ...extra,
  };
  services.sessionRepo.create(s, {
    workspaceMode: "repo_root",
    workspaceFallback: null,
    forced: null,
    queuedBehind: [],
  });
  return s;
}

const lostStart = (id: string, hasInput: boolean) =>
  recordDispatched(services.sessionRepo, id, {
    operationId: `op-${id}`,
    kind: "start",
    runnerInstanceId: "before-the-restart",
    dispatchedAt: AT,
    turnsBefore: 0,
    hasInput,
    hadResumeToken: true,
  });

const status = (id: string) => services.sessionRepo.get(id).status;
const text = (t: string) => ({ input: { text: t, attachments: [] }, whenBusy: "queue" as const });
const started = () =>
  calls.flatMap((c) => (c.name === "session.start" ? [[c.sessionId, c.input?.text]] : []));
const waiting = () => services.waiting.snapshot();

describe("a start lost to a restart", () => {
  it("that only opened a session waits for the next message, which opens it again", async () => {
    session({ role: "pm", workKey: "pm:shop" });
    lostStart("s1", false);
    await services.recovery.onRunnerReady();
    expect(status("s1")).toBe("idle");
    expect(waiting().items).toEqual([]);
    await services.sessions.send("s1", text("What's next?"));
    expect(started()).toEqual([["s1", expect.stringContaining("What's next?")]]);
  });

  it("that may have sent a request is never sent again by itself, and says it waits for a person", async () => {
    session({ role: "agent", workKey: "task:1" });
    lostStart("s1", true);
    await services.recovery.onRunnerReady();
    expect(status("s1")).toBe("queued");
    services.lifecycle.drainQueue();
    await services.sessions.send("s1", text("A notice"), "agent-rishi");
    expect(started()).toEqual([]);
    expect(waiting()).toMatchObject({
      actionRequiredCount: 1,
      autoResumeCount: 0,
      items: [{ entityId: "s1", autoResumes: false, actionRequired: true }],
    });
    expect(waiting().items[0]?.blocker).toMatch(/can't tell whether it ran/);
    // The person's message is the answer: the session carries on from it.
    await services.sessions.send("s1", text("Carry on"));
    await expect.poll(started).toEqual([["s1", expect.stringContaining("Carry on")]]);
    expect(waiting().items).toEqual([]);
  });

  it("of a project manager that an earlier version left queued is settled too", async () => {
    session({ role: "pm", workKey: "pm:shop", status: "queued" });
    services.sessionRepo.setStartMeta("s1", (m) => ({
      ...(m as NonNullable<typeof m>),
      pending: { workspace: { mode: "repo_root" }, uncertain: true },
    }));
    await services.recovery.onRunnerReady();
    expect(status("s1")).toBe("idle");
  });

  it("whose workspace was still being made fails with the reason, instead of starting for good", async () => {
    session({ role: "agent", workKey: "automation:deps", resumeToken: null });
    await services.recovery.onRunnerReady();
    expect(status("s1")).toBe("failed");
    const item = services.inbox.list({ sessionId: "s1" })[0];
    expect(item).toMatchObject({ kind: "run_failed", status: "open", body: CUT_OFF_START });
  });
});
