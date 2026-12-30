import type { InboxItem, PlanningRun } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { planningStoppedNotice } from "../src/services/teams/planning-inbox";
import { planningNews } from "../src/services/teams/planning-news";
import { planningPrompt } from "../src/services/teams/planning-prompt";
import { acceptReport } from "../src/services/teams/planning-state";
import { reportJson, retriedStep } from "../src/services/teams/planning-step";

const NOW = "2026-11-10T10:00:00.000Z";
const run = (over: Partial<PlanningRun> = {}): PlanningRun => ({
  id: "r1",
  projectId: "p1",
  goal: "Add a median",
  targetBudgetUsd: null,
  stage: "research",
  status: "running",
  reason: null,
  context: [],
  reports: [],
  planProvider: null,
  reviewsDispatched: 0,
  automaticCycles: 0,
  active: { sessionId: "s1", counted: true },
  approval: null,
  approvedRepository: null,
  workspaceOutput: null,
  claimedTask: null,
  createdAt: NOW,
  updatedAt: NOW,
  ...over,
});
const research = (evidenceRefs: string[]) => ({
  problem: "No median",
  findings: [{ id: "f1", summary: "Only mean is there", evidenceRefs }],
  constraints: [],
  openQuestions: [],
  sources: [
    { id: "src-1", url: "https://example.com/a", date: "2026-11-01", source: "A", claim: "B" },
  ],
});

/** A planning run goes on by itself where nobody has to decide, and says so where somebody has. */
describe("a planning step that failed", () => {
  it("accepts evidence from the repository beside web sources, and no made-up source", () => {
    const named = [
      "https://example.com/a/ (read today)",
      "https://example.com/a#b",
      "src-1, table",
    ];
    for (const ref of [
      "stats.js:1-4",
      "src/a.ts",
      "README.md (Usage)",
      "./x/y",
      "src-1",
      ...named,
    ]) {
      expect(acceptReport(run(), research([ref]), "claude").stage, ref).toBe("plan");
    }
    for (const ref of [
      "missing-src",
      "https://example.com/other",
      "https://example.com/a/b",
      "src-10",
      "file:///etc/passwd",
    ]) {
      expect(() => acceptReport(run(), research([ref]), "claude"), ref).toThrow(/unknown evidence/);
    }
  });

  it("numbers the plan itself, whatever number the planner wrote", () => {
    const report = {
      planVersion: 2,
      goal: "Add a median",
      inScope: ["median"],
      outOfScope: [],
      tasks: [
        {
          taskKey: "median",
          title: "Median",
          description: "Add it",
          acceptanceCriteria: ["It works"],
          dependencies: [],
        },
      ],
      risks: [],
      questionResolutions: [],
      addressedFindingIds: [],
    };
    const planned = acceptReport(run({ stage: "plan" }), report, "claude");
    expect(planned.stage).toBe("review");
    const last = planned.reports.at(-1);
    expect(last?.kind === "plan" && last.report.planVersion).toBe(1);
  });

  it("revises the scope for the budget only when the figures don't fit it", () => {
    const entry = (kind: string, report: object) =>
      ({ id: kind, kind, report }) as unknown as PlanningRun["reports"][number];
    const reports = [
      entry("plan", { planVersion: 1, tasks: [{ taskKey: "median" }] }),
      entry("review", { planVersion: 1, verdict: "approved" }),
    ];
    const estimated = (high: number, over: Partial<PlanningRun>, scopeChangeRequired?: string) =>
      acceptReport(
        run({ stage: "estimate", reports, ...over }),
        {
          planVersion: 1,
          estimateVersion: 4,
          costByTaskUsd: [{ taskKey: "median", costUsd: high }],
          estimatedRangeUsd: { low: 0, high },
          requestedCapUsd: high,
          assumptions: [],
          scopeChangeRequired,
          modelPlan: [{ taskKey: "median", source: "sign-in:claude", model: "m" }],
        },
        "claude",
      );
    const none = "None: the estimate is well within the target.";
    for (const over of [{ targetBudgetUsd: 5 }, { targetBudgetUsd: null }]) {
      const fits = estimated(0.6, over, none);
      expect(fits.status).toBe("awaiting_approval");
      const last = fits.reports.at(-1);
      expect(last?.kind === "estimate" && last.report.estimateVersion).toBe(1);
      expect(last?.kind === "estimate" && last.report.scopeChangeRequired).toBeUndefined();
    }
    expect(estimated(9, { targetBudgetUsd: 5 }, "Drop a task").stage).toBe("plan");
    expect(estimated(3, { lowerCapThanUsd: 3 }, "Drop a task").stage).toBe("plan");
  });

  it("reads the report also with words or a fence around it", () => {
    const fence = "```";
    for (const text of [
      '{"a":{"b":1}}',
      `${fence}json\n{"a":{"b":1}}\n${fence}`,
      `Here it is:\n\n${fence}json\n{"a":{"b":1}}\n${fence}\n\nDone.`,
      'My report: {"a":{"b":1}} That is all.',
    ]) {
      expect(reportJson(text), text).toEqual({ a: { b: 1 } });
    }
    // A line written as it is inside a text, which JSON doesn't allow.
    const lines = 'Here it is: {"a": "one\n\n\ttwo \\"three\\"\\n",\n  "b": 1}';
    expect(reportJson(lines)).toEqual({ a: 'one\n\n\ttwo "three"\n', b: 1 });
    expect(reportJson(`\`\`\`json\n${lines.slice(12)}\n\`\`\``)).toMatchObject({ b: 1 });
    for (const text of ["", "No report", "[1]", '{"a":']) {
      expect(() => reportJson(text), text).toThrow();
    }
  });

  it("asks again twice with what was wrong, then waits for the owner", () => {
    const again = (r: PlanningRun) =>
      retriedStep({ ...r, active: run().active }, "invalid_planning_report", "goal: Required");
    const first = again(run());
    expect(first).toMatchObject({ status: "ready", reason: null, active: null, stage: "research" });
    expect(planningPrompt(first, "research")).toContain("not accepted: goal: Required");
    const second = again(first);
    expect(second).toMatchObject({ status: "ready", stepFailures: { count: 2 } });
    const third = again(second);
    expect(third).toMatchObject({ status: "queued", reason: "invalid_planning_report" });
    // Resumed, or after a good report, the step has all its tries again.
    expect(third.stepFailures).toBeUndefined();
    const good = acceptReport({ ...second, active: run().active }, research(["a.js"]), "claude");
    expect(good.stepFailures).toBeUndefined();
    expect(planningPrompt(good, "plan")).not.toContain("not accepted");
  });

  it("tells every role that nobody answers, and to settle a choice with a stated default", () => {
    for (const stage of ["research", "plan", "review", "estimate"] as const) {
      expect(planningPrompt(run(), stage), stage).toContain("Nobody can be asked");
    }
    expect(planningPrompt(run(), "plan")).toContain("as an assumption the owner can change");
    expect(planningPrompt(run(), "review")).toContain("never ask for a decision of the owner");
  });

  it("takes a finding that names one of the run's earlier reports", () => {
    const first = acceptReport(run(), research(["a.js"]), "claude");
    const id = first.reports[0]?.id as string;
    const again = { ...first, stage: "research" as const, active: run().active };
    expect(acceptReport(again, research([`inputs: ${id}`]), "claude").reports).toHaveLength(2);
  });

  it("takes another model without using up a try, and spends no review nobody gave", () => {
    const other = retriedStep(run(), "planning_model_limited", undefined, true);
    expect(other).toMatchObject({ status: "ready", reason: null });
    expect(other.stepFailures).toBeUndefined();
    for (const otherModel of [true, false]) {
      const last = run({ stage: "review", reviewsDispatched: 3 });
      expect(retriedStep(last, "invalid_planning_report", undefined, otherModel)).toMatchObject({
        status: "ready",
        stage: "review",
        reviewsDispatched: 2,
      });
    }
    const uncounted = run({
      stage: "review",
      reviewsDispatched: 1,
      active: { sessionId: "s1", counted: false },
    });
    expect(retriedStep(uncounted, "planning_model_limited", undefined, true)).toMatchObject({
      reviewsDispatched: 1,
    });
  });

  it("puts one notice in the inbox for a run only the owner can move on", () => {
    let open: InboxItem | undefined;
    const inbox = {
      find: () => open,
      closeEvent: (item: InboxItem) => ({ type: "closed", item }),
    } as never;
    const stopped = run({ status: "queued", reason: "invalid_planning_report", active: null });
    const [created] = planningStoppedNotice(inbox, stopped);
    expect(created?.type).toBe("inbox.created");
    open = (created as { payload: { item: InboxItem } }).payload.item;
    expect(open).toMatchObject({
      projectId: "p1",
      title: "Planning Team stopped at the researcher",
    });
    expect(open.body).toMatch(/Add a median[\s\S]*Planning tab/);
    expect(planningStoppedNotice(inbox, { ...stopped, status: "ready", reason: null })).toEqual([
      { type: "closed", item: open },
    ]);
    open = undefined;
    // It goes on by itself: a second review cycle, a step tried again.
    const cycle = { ...stopped, reason: "review_cycle_complete" };
    expect(planningStoppedNotice(inbox, cycle)).toEqual([]);
    const review = {
      kind: "review",
      report: { blockingFindings: [{ id: "b", reason: "Which mode wins a tie?" }] },
    } as unknown as PlanningRun["reports"][number];
    const [ended] = planningStoppedNotice(inbox, {
      ...cycle,
      automaticCycles: 1,
      reports: [review],
    });
    expect(JSON.stringify(ended)).toContain("- Which mode wins a tie?");
    expect(planningStoppedNotice(inbox, run())).toEqual([]);
  });

  it("tells whoever asked for it when it waits, is in place or stopped, and nobody else", () => {
    const told = (over: Partial<PlanningRun>) =>
      planningNews(run({ active: null, ...over })).map((n) => [n.notice.target, n.wake]);
    const stopped = { status: "queued", reason: "invalid_planning_report" } as const;
    const pm = { sessionId: "pm1" };
    expect(told({ ...stopped, askedBy: pm })).toEqual([["pm", true]]);
    expect(told({ ...stopped, askedBy: { ...pm, reportTo: "orchestrator" } })).toEqual([
      ["orchestrator", true],
      ["pm", false],
    ]);
    // Started on the Planning tab by the user, or still at work.
    expect(told(stopped)).toEqual([]);
    expect(told({ askedBy: pm })).toEqual([]);
    const saved = planningNews(
      run({
        status: "completed",
        askedBy: pm,
        workspaceOutput: { path: "plans/00000000-0000-0000-0000-000000000000.md" },
      }),
    )[0]?.notice;
    expect(saved?.type === "reminder" && saved.data.note).toMatch(/Add a median.*saved as plans/);
  });
});
