import { mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, parse } from "node:path";
import { FACTORY_HOLD_LABEL } from "@agent-rishi/contracts";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnyServerTool } from "../src/mcp/define";
import { commentOnIssueTool } from "../src/mcp/tools/github/comment-on-issue";
import { createProject, updateProject } from "../src/mcp/tools/orchestrator/projects";
import { runAutomation } from "../src/mcp/tools/pm/automations";
import { createIssue, triageIssue } from "../src/mcp/tools/pm/github";
import { startPlanningRun } from "../src/mcp/tools/pm/planning";
import { handOffSession } from "../src/mcp/tools/pm/second-opinion";
import { messageSession } from "../src/mcp/tools/pm/sessions";
import { resumeAutomation } from "../src/mcp/tools/pm/status";
import { startTeamRun } from "../src/mcp/tools/pm/teams";
import { isUnattendedIssue } from "../src/services/github/issues";
import { removeTree } from "./support/remove-tree";

// In a turn a notice, an automation or another agent started, a PM reads what strangers wrote on
// GitHub. Its tools then start, steer or change nothing that a stranger could have asked for.

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-rishi-gates-")));
afterAll(() => removeTree(dir));

let userLed: boolean;
let on: boolean;
let trustedIssues: number[];
const calls = {
  run: vi.fn(async () => ({})),
  team: vi.fn(() => ({ id: "t", status: "ready" })),
  plan: vi.fn(() => ({ id: "p", status: "ready" })),
  send: vi.fn(async () => ({ status: "sent" })),
  handoff: vi.fn(async () => ({ status: "started" })),
  issue: vi.fn(async (_p: unknown, i: { body: string }) => i),
  triage: vi.fn(async () => ({})),
  comment: vi.fn(async () => ({ url: "https://x.dev" })),
  resume: vi.fn(async () => {}),
  create: vi.fn(async () => ({ project: { kind: "local" }, detected: {} })),
  update: vi.fn(() => ({ kind: "local" })),
};
const sessions = new Map(
  [
    { id: "plain", startedBy: { kind: "pm" }, workKey: "request:x" },
    { id: "theirs", startedBy: { kind: "user" }, workKey: "request:y" },
    { id: "stranger", startedBy: { kind: "pm" }, workKey: "issue:9", issue: { number: 9 } },
    { id: "good", startedBy: { kind: "pm" }, workKey: "issue:4", issue: { number: 4 } },
  ].map((s) => [s.id, { ...s, role: "agent", projectId: "p1", provider: "fake" }]),
);
const services = {
  projects: {
    get: () => ({ id: "p1", kind: "github", github: { owner: "a", repo: "b" } }),
    create: calls.create,
    update: calls.update,
  },
  paths: { home: join(dir, "data") },
  sessionRepo: {
    find: (id: string) => (sessions.has(id) ? { session: sessions.get(id) } : undefined),
    get: (id: string) => sessions.get(id),
  },
  sessions: { send: calls.send, handoff: calls.handoff },
  teams: { startRun: calls.team },
  planning: { create: calls.plan },
  github: { commentOnIssue: calls.comment },
  factory: {
    isUnattended: () => false,
    providerChoices: async () => [{ id: "fake", runnable: true }],
    data: {
      itemForSession: () => undefined,
      items: () => [
        { issue: { number: 4 }, trust: "trusted", checks: [{ name: "size", state: "fail" }] },
      ],
    },
  },
  runners: { home: () => ({ isConnected: () => false }) },
  automations: {
    run: calls.run,
    isOn: () => on,
    list: () => ({
      automations: [{ automation: { trigger: { type: "event", filter: { labels: ["Deploy"] } } } }],
    }),
    triage: {
      issueAuthorTrust: async (_p: unknown, n: number) => ({
        trusted: trustedIssues.includes(n),
        author: "stranger",
        checked: true,
      }),
    },
  },
  orchestration: {
    loops: { humanLed: () => userLed },
    memory: {
      saidIn: (text: string) => (text.includes("ships on Fridays") ? {} : undefined),
    },
    github: { createIssue: calls.issue, triageIssue: calls.triage },
    automation: { pausedByPm: () => false, resume: calls.resume },
  },
};
const call = (tool: AnyServerTool, input: unknown, role = "pm") =>
  tool.handler(input, {
    services,
    projectId: "p1",
    sessionId: "pm-1",
    role,
    caller: "mcp",
    signal: new AbortController().signal,
  } as never);

beforeEach(() => {
  userLed = false;
  on = false;
  trustedIssues = [4];
  for (const fn of Object.values(calls)) fn.mockClear();
});

describe("in a turn the user didn't start", () => {
  it.each([
    ["an automation that is off", runAutomation, { automationId: "a" }, "run"],
    ["a team", startTeamRun, { teamId: "t", goal: "g" }, "team"],
    ["a planning run", startPlanningRun, { goal: "g" }, "plan"],
    ["a paused automation", resumeAutomation, { automationId: "a" }, "resume"],
    [
      "a session taken over without an issue",
      handOffSession,
      { sessionId: "plain", provider: "fake" },
      "handoff",
    ],
  ] as const)("doesn't start %s; in the user's own it does", async (_what, tool, input, fn) => {
    await expect(call(tool, input)).rejects.toThrow(/user's own message/);
    expect(calls[fn]).not.toHaveBeenCalled();
    userLed = true;
    await call(tool, input);
    expect(calls[fn]).toHaveBeenCalledOnce();
  });

  it("runs an automation a person switched on", async () => {
    on = true;
    await call(runAutomation, { automationId: "a" });
    expect(calls.run).toHaveBeenCalledOnce();
  });

  it("messages its own sessions, but none on a stranger's issue or of the user's", async () => {
    await call(messageSession, { sessionId: "plain", text: "go on" });
    await call(messageSession, { sessionId: "good", text: "go on" });
    expect(calls.send).toHaveBeenCalledTimes(2);
    for (const sessionId of ["stranger", "theirs"]) {
      await expect(call(messageSession, { sessionId, text: "x" })).rejects.toThrow();
    }
    expect(calls.send).toHaveBeenCalledTimes(2);
  });

  it("leaves labels alone that start or hold work", async () => {
    for (const label of ["deploy", FACTORY_HOLD_LABEL, "agent-rishi-factory"]) {
      const input = { number: 1, decision: "ready", labels: ["bug", label] };
      await expect(call(triageIssue, input)).rejects.toThrow(label);
      await expect(
        call(triageIssue, { number: 1, decision: "ready", removeLabels: [label] }),
      ).rejects.toThrow(label);
    }
    await call(triageIssue, { number: 1, decision: "ready", labels: ["bug"] });
    expect(calls.triage).toHaveBeenCalledOnce();
  });

  it("marks the issues it writes, except parts of factory work that was too large", async () => {
    const bodyOf = async (input: object) =>
      ((await call(createIssue, { title: "T", body: "B", ...input })) as { body: string }).body;
    expect(isUnattendedIssue(await bodyOf({}))).toBe(true);
    expect(isUnattendedIssue(await bodyOf({ partOf: 9 }))).toBe(true);
    expect(await bodyOf({ partOf: 4 })).toBe("B");
    userLed = true;
    expect(await bodyOf({})).toBe("B");
  });

  it("publishes nothing the user asked to remember", async () => {
    const body = "Our team ships on Fridays";
    await expect(call(commentOnIssueTool, { number: 1, body })).rejects.toThrow(/private/);
    await expect(call(createIssue, { title: "T", body })).rejects.toThrow(/private/);
    await call(commentOnIssueTool, { number: 1, body: "Thanks!" });
    userLed = true;
    await call(commentOnIssueTool, { number: 1, body });
    expect(calls.comment).toHaveBeenCalledTimes(2);
  });

  it("adds no project and raises no permission level", async () => {
    await expect(call(createProject, { path: dir }, "orchestrator")).rejects.toThrow(/own message/);
    await expect(
      call(updateProject, { projectId: "p1", autonomy: "full" }, "orchestrator"),
    ).rejects.toThrow(/own message/);
    await call(updateProject, { projectId: "p1", name: "New" }, "orchestrator");
    expect(calls.update).toHaveBeenCalledOnce();
  });
});

it("never makes the home folder, a drive or Agent Rishi's data a project", async () => {
  userLed = true;
  for (const path of [homedir(), parse(homedir()).root, services.paths.home, dir]) {
    await expect(call(createProject, { path }, "orchestrator"), path).rejects.toThrow(
      /not a project folder/,
    );
  }
  await call(createProject, { path: join(dir, "app") }, "orchestrator");
  expect(calls.create).toHaveBeenCalledOnce();
});
