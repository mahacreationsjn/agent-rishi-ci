import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryLesson, PlanningRun } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunningServer, startServer } from "../src";
import { factoryLessons } from "../src/db/schema";
import { buildHandoffBriefTool, startSession } from "../src/mcp/tools/pm/sessions";
import { removeTree } from "./support/remove-tree";

const TOKEN = "e".repeat(64);

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60_000).toISOString();

describe("PM short-term low-token handoff", () => {
  let home: string;
  let dataDir: string;
  let repoDir: string;
  let server: RunningServer;
  let projectId: string;
  let planningRunId: string;

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${server.url}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, json: () => JSON.parse(text) as Record<string, unknown> };
  };

  const pmCtx = () =>
    ({
      services: server.services,
      role: "pm",
      caller: "mcp",
      signal: new AbortController().signal,
      projectId,
      sessionId: null,
    }) as never;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "agent-rishi-handoff-"));
    dataDir = join(home, "data");
    repoDir = join(home, "work", "app");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(join(repoDir, ".agent-rishi"), { recursive: true });
    writeFileSync(
      join(repoDir, ".agent-rishi", "notes.md"),
      "# Decisions\n\n- Use Zod schemas at all API boundaries.\n",
    );

    server = await startServer({
      port: 0,
      dataDir,
      token: TOKEN,
      runner: false,
      secrets: "memory",
      checkSetupOnStart: false,
      enableFakeProvider: true,
      userHome: join(home, "user"),
    });

    const made = await call("POST", "/projects", {
      source: { type: "local", path: repoDir },
    });
    projectId = (made.json() as { project: { id: string } }).project.id;

    // Seed a PlanningRun with sizable persisted reports (research, plan, review, estimate).
    planningRunId = "00000000-0000-4000-8000-000000000101";
    const now = new Date().toISOString();
    const padding = "Detailed codebase analysis and dependency trace. ".repeat(40);
    const run = PlanningRun.parse({
      id: planningRunId,
      projectId,
      goal: "Implement short-term low-token handoffs",
      targetBudgetUsd: 5,
      stage: "approval",
      status: "awaiting_approval",
      reason: null,
      context: [padding],
      reports: [
        {
          id: "rep-res-1",
          projectId,
          runId: planningRunId,
          stepId: "research",
          roleId: "planning-researcher",
          schemaVersion: 1,
          inputReportIds: [],
          kind: "research",
          recordedAt: now,
          report: {
            problem: `Handoffs currently serialize large transcripts. ${padding}`,
            findings: [
              {
                id: "f1",
                summary: `Existing planning reports store structured fields. ${padding}`,
                evidenceRefs: ["apps/server/src/services/teams/planning-state.ts#L1-L40"],
              },
            ],
            constraints: ["Zero extra model calls for handoff brief assembly"],
            openQuestions: [],
          },
        },
        {
          id: "rep-plan-1",
          projectId,
          runId: planningRunId,
          stepId: "plan",
          roleId: "planning-planner",
          schemaVersion: 1,
          inputReportIds: ["rep-res-1"],
          kind: "plan",
          recordedAt: now,
          report: {
            planVersion: 2,
            goal: "Build deterministic 5-section short-term brief",
            inScope: ["Short-term brief builder", "PM tool integration"],
            outOfScope: ["External telemetry"],
            tasks: [
              {
                taskKey: "t1",
                title: "Add short-term handoff builder",
                description: padding,
                acceptanceCriteria: ["Contains all 5 sections and zero model calls"],
                dependencies: [],
              },
            ],
            risks: [],
            questionResolutions: [],
            addressedFindingIds: ["f1"],
          },
        },
        {
          id: "rep-rev-1",
          projectId,
          runId: planningRunId,
          stepId: "review",
          roleId: "planning-reviewer",
          schemaVersion: 1,
          inputReportIds: ["rep-plan-1"],
          kind: "review",
          recordedAt: now,
          report: {
            planVersion: 2,
            verdict: "approved",
            summary: "Verified against repo contracts and test suite.",
            blockingFindings: [],
          },
        },
      ],
      planProvider: "claude",
      reviewsDispatched: 1,
      automaticCycles: 0,
      active: null,
      approval: null,
      approvedRepository: null,
      workspaceOutput: { path: `plans/${planningRunId}.md` },
      claimedTask: null,
      createdAt: now,
      updatedAt: now,
    });
    server.services.store.append([
      { type: "planning_run.updated", sessionId: null, payload: { run } },
    ]);

    // Seed one active factory lesson and one forgotten factory lesson.
    const activeLesson = FactoryLesson.parse({
      id: "00000000-0000-4000-8000-000000000201",
      projectId,
      text: "Always add a unit test next to the service module.",
      key: "always add a unit test next to the service module",
      itemId: "00000000-0000-4000-8000-000000000301",
      prNumber: 42,
      reviewerProvider: "claude",
      times: 2,
      createdAt: daysAgo(2),
      lastSeenAt: now,
      removedAt: null,
    });
    const forgottenLesson = FactoryLesson.parse({
      ...activeLesson,
      id: "00000000-0000-4000-8000-000000000202",
      text: "Obsolete rule that was forgotten.",
      key: "obsolete rule that was forgotten",
      removedAt: now,
    });
    server.database.db
      .insert(factoryLessons)
      .values([
        {
          id: activeLesson.id,
          projectId,
          key: activeLesson.key,
          lesson: activeLesson,
          lastSeenAt: now,
          removedAt: null,
        },
        {
          id: forgottenLesson.id,
          projectId,
          key: forgottenLesson.key,
          lesson: forgottenLesson,
          lastSeenAt: now,
          removedAt: now,
        },
      ])
      .run();
  });

  afterEach(async () => {
    await server.close();
    await removeTree(home);
  });

  it("builds a zero-model-call short-term brief with all 5 sections and measurable savings", async () => {
    const res = (await buildHandoffBriefTool.handler(
      {
        task: "Implement task t1 from approved plan",
        workKey: "request:short-term-handoff",
        tier: "short-term",
        planningRunId,
        temporaryContext: "Ephemeral session chatter that should stay out of short-term",
      },
      pmCtx(),
    )) as {
      brief: string;
      metrics: {
        tier: string;
        briefChars: number;
        baselineChars: number;
        savedChars: number;
        savedPercent: number;
        reportRefsCount: number;
        modelCalls: number;
      };
    };

    expect(res.metrics.tier).toBe("short-term");
    expect(res.metrics.modelCalls).toBe(0);
    expect(res.metrics.savedChars).toBeGreaterThan(0);
    expect(res.metrics.savedPercent).toBeGreaterThan(50);
    expect(res.metrics.reportRefsCount).toBeGreaterThanOrEqual(3);

    expect(res.brief).toContain("## What to do");
    expect(res.brief).toContain("## Rules");
    expect(res.brief).toContain("## Last verified");
    expect(res.brief).toContain("## Done criteria");
    expect(res.brief).toContain("## Evidence");
    expect(res.brief).toContain("rep-rev-1");
    expect(res.brief).toContain(`plans/${planningRunId}.md`);
    // Short-term excludes temporary session context and long-term notes/lessons.
    expect(res.brief).not.toContain("Ephemeral session chatter");
    expect(res.brief).not.toContain("Always add a unit test");
  });

  it("separates temporary and long-term tiers while surviving server restarts", async () => {
    // Restart the server against the same dataDir to verify short-term durability.
    await server.close();
    server = await startServer({
      port: 0,
      dataDir,
      token: TOKEN,
      runner: false,
      secrets: "memory",
      checkSetupOnStart: false,
      enableFakeProvider: true,
      userHome: join(home, "user"),
    });

    const tempRes = (await buildHandoffBriefTool.handler(
      {
        task: "Inspect bug",
        tier: "temporary",
        planningRunId,
        temporaryContext: "User asked to check edge case X first.",
      },
      pmCtx(),
    )) as { brief: string };
    expect(tempRes.brief).toContain("User asked to check edge case X first.");

    const longRes = (await buildHandoffBriefTool.handler(
      {
        task: "Implement task t1",
        tier: "long-term",
        planningRunId,
      },
      pmCtx(),
    )) as { brief: string };
    expect(longRes.brief).toContain("Use Zod schemas at all API boundaries.");
    expect(longRes.brief).toContain("Always add a unit test next to the service module.");
    expect(longRes.brief).not.toContain("Obsolete rule that was forgotten.");

    // Delegating via start_session with handoff uses the short-term brief & returns metrics.
    const started = (await startSession.handler(
      {
        purpose: "Execute t1 with short-term handoff",
        workKey: "request:t1",
        provider: "fake",
        handoff: { tier: "short-term", planningRunId },
      },
      pmCtx(),
    )) as {
      status: string;
      sessionId: string;
      handoffMetrics?: { modelCalls: number; savedChars: number };
    };
    expect(started.status).toBe("started");
    expect(started.handoffMetrics?.modelCalls).toBe(0);
    expect(started.handoffMetrics?.savedChars).toBeGreaterThan(0);
  });

  /** The long-term brief for a task, as the PM gets it. */
  const longBrief = async () =>
    (
      (await buildHandoffBriefTool.handler(
        { task: "Implement task t1", tier: "long-term" },
        pmCtx(),
      )) as { brief: string }
    ).brief;

  it("carries only the lessons the factory's own briefs carry", async () => {
    const known = server.services.factory.data.lessons(projectId)[0];
    if (!known) throw new Error("no lesson");
    const learn = (id: number, text: string, createdAt: string) =>
      server.services.factory.data.saveLesson({
        ...known,
        id: `00000000-0000-4000-8000-00000000040${id}`,
        text,
        key: text.toLowerCase(),
        createdAt,
      });
    // Learned today: listed in the digest first, so a person can forget it before it steers anyone.
    learn(1, "Learned an hour ago.", new Date(Date.now() - 60 * 60_000).toISOString());
    // Advice Agent Rishi retired.
    learn(2, "Unset AGENT_RISHI_HOME before running the tests.", daysAgo(9));
    const brief = await longBrief();
    expect(brief).toContain("Always add a unit test next to the service module.");
    expect(brief).not.toContain("Learned an hour ago.");
    expect(brief).not.toContain("AGENT_RISHI_HOME");

    // "Learn from reviews" off: no lesson goes into any brief.
    const loop = server.services.factory.data.loopOrNew(projectId);
    server.services.factory.data.saveLoop({
      ...loop,
      tuning: { ...loop.tuning, learnFromReviews: false },
    });
    expect(await longBrief()).not.toContain("Lesson:");
  });

  it("carries the newest project decisions and says how many it left out", async () => {
    const lines = Array.from({ length: 8 }, (_, n) => `- Decision number ${n + 1}.`);
    writeFileSync(
      join(repoDir, ".agent-rishi", "notes.md"),
      `# Decisions\n\n${lines.join("\n")}\n`,
    );
    const brief = await longBrief();
    expect(brief).toContain("Decision number 8.");
    expect(brief).toContain("Decision number 4.");
    expect(brief).not.toContain("Decision number 3.");
    expect(brief).toContain("3 earlier project decisions are in .agent-rishi/notes.md");
  });

  it("carries what the user said and the decisions about the task once agents use the memory", async () => {
    const lines = Array.from({ length: 8 }, (_, n) => `- Decision number ${n + 1}.`);
    writeFileSync(
      join(repoDir, ".agent-rishi", "notes.md"),
      `- Invoices round to whole rupees.\n${lines.join("\n")}\n`,
    );
    const { orchestration, settings } = server.services;
    orchestration.memory.remember(projectId, "The shop is closed on Sundays");
    const ask = async () =>
      (
        (await buildHandoffBriefTool.handler(
          { task: "Fix how invoices are rounded", tier: "long-term" },
          pmCtx(),
        )) as { brief: string }
      ).brief;
    expect(await ask()).not.toMatch(/Sundays|whole rupees/);
    settings.update({ memory: { inAgentWork: true } });
    const brief = await ask();
    expect(brief).toMatch(/From the user, private.*: The shop is closed on Sundays/);
    expect(brief).toContain("Project decision: Invoices round to whole rupees.");
    expect(brief).not.toContain("Decision number 8.");
    expect(brief).toContain("8 other project decisions are in .agent-rishi/notes.md");
    // What a builder learned and the user approved, also with no notes file.
    const learner = { id: "s1", role: "agent", projectId } as never;
    orchestration.memory.work.learn(learner, undefined, ["Invoices need the tax table loaded"]);
    const waiting = orchestration.memory.list().find((m) => m.content.includes("tax table"));
    orchestration.memory.approve(waiting?.id as string);
    writeFileSync(join(repoDir, ".agent-rishi", "notes.md"), "");
    expect(await ask()).toContain("Invoices need the tax table loaded");
    // Not into work of an author the project doesn't trust.
    const { id } = server.services.factory.data.createItem({
      projectId,
      workKey: "issue:9",
      title: "Fix rounding",
      summary: "By a stranger",
      source: "issue",
      stage: "backlog",
      trust: "admitted",
    } as never);
    const { brief: strangers } = (await buildHandoffBriefTool.handler(
      { task: "Fix how invoices are rounded", tier: "long-term", factoryItemId: id },
      pmCtx(),
    )) as { brief: string };
    expect(strangers).not.toContain("Sundays");
    // Nor on a pull request, which anyone may have written.
    const onPr = await buildHandoffBriefTool.handler(
      { task: "Fix how invoices are rounded", tier: "long-term", workKey: "pr:5" },
      pmCtx(),
    );
    expect((onPr as { brief: string }).brief).not.toContain("Sundays");
    expect(brief).toContain("Always add a unit test next to the service module.");
  });

  it("says a prompt is too long for a handoff brief instead of failing on it", async () => {
    await expect(
      startSession.handler(
        {
          purpose: "Execute t1",
          workKey: "request:long",
          provider: "fake",
          prompt: "word ".repeat(500),
          handoff: { tier: "short-term" },
        },
        pmCtx(),
      ),
    ).rejects.toThrow(/at most 2,000 characters.*leave out `handoff`/);
  });
});
