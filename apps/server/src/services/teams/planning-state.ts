import { randomUUID } from "node:crypto";
import {
  BUILT_IN_PLANNING_TEAM,
  type PlanningApprovalDecision,
  PlanningEstimateReport,
  type PlanningModelStage,
  type PlanningReport,
  PlanningReviewReport,
  type PlanningRun,
  PlanReport,
  ResearchReport,
} from "@agent-rishi/contracts";
import { conflict } from "../errors";

export const planningReports = {
  research: { role: "researcher", schema: ResearchReport },
  plan: { role: "planner", schema: PlanReport },
  review: { role: "reviewer", schema: PlanningReviewReport },
  estimate: { role: "budget-estimator", schema: PlanningEstimateReport },
} as const;

const policy = BUILT_IN_PLANNING_TEAM.steps[1];

export function latest<K extends PlanningReport["kind"]>(
  run: PlanningRun,
  kind: K,
): Extract<PlanningReport, { kind: K }> | undefined {
  return run.reports.findLast(
    (report): report is Extract<PlanningReport, { kind: K }> => report.kind === kind,
  );
}

export function planningInputs(run: PlanningRun, stage: PlanningModelStage) {
  const plan = latest(run, "plan");
  const review = latest(run, "review");
  if (stage !== "estimate") return [latest(run, "research"), plan, review];
  const estimate = latest(run, "estimate");
  return [
    plan,
    review,
    estimate?.report.planVersion === plan?.report.planVersion ? estimate : undefined,
  ];
}

export function modelStage(run: PlanningRun): PlanningModelStage | undefined {
  return run.stage in planningReports ? (run.stage as PlanningModelStage) : undefined;
}

function invalid(reason: string): never {
  throw conflict(reason, "invalid_planning_report");
}

/** A place in the repository, as findings cite it: `src/a.ts`, `stats.js:1-4`, `README.md (Usage)`. */
const REPOSITORY_REF = /^(?![a-z][a-z0-9+.-]*:\/\/)\S*[\w)\]-](?:\/|\.\w)/i;

/**
 * Verify that when structured `sources` are attached to a ResearchReport (F11.2), every finding
 * reference maps to a persisted source entry with URL, date, source name, and claim, or names a
 * place in the repository: a source has a URL, so a file can't be one. `earlier`: the ids of the
 * run's reports, which a revised finding may name as well.
 */
export function validateResearchEvidence(
  report: ResearchReport,
  earlier: readonly string[] = [],
): void {
  if (!report.sources) return;
  const known = report.sources.flatMap(({ id, url }) => [id, url.replace(/\/$/, "")]);
  // The source itself, or with a note after it: "https://a.example/x/ (read today)".
  const names = (ref: string) =>
    known.some((k) => ref.startsWith(k) && /^\/?(?:$|[\s#(,;])/.test(ref.slice(k.length)));
  for (const finding of report.findings) {
    for (const ref of finding.evidenceRefs) {
      if (names(ref) || REPOSITORY_REF.test(ref)) continue;
      if (!earlier.some((id) => ref.includes(id))) {
        invalid(`Research finding "${finding.id}" cites unknown evidence ref "${ref}".`);
      }
    }
  }
}

/**
 * A report with its plan's and its own number as the run counts them. A step only ever sees one
 * plan, so a number a model got wrong says nothing about its work.
 */
function numbered(report: unknown, versions: Record<string, number>): unknown {
  return report && typeof report === "object" ? { ...report, ...versions } : report;
}

export function acceptReport(run: PlanningRun, text: unknown, provider: string): PlanningRun {
  const stage = modelStage(run);
  if (!stage || !run.active?.counted) return invalid("This step has no active dispatch.");
  const meta = {
    id: randomUUID(),
    projectId: run.projectId,
    runId: run.id,
    stepId: run.active.sessionId,
    roleId: planningReports[stage].role,
    schemaVersion: 1 as const,
    inputReportIds: planningInputs(run, stage).flatMap((entry) => (entry ? [entry.id] : [])),
    recordedAt: new Date().toISOString(),
  };
  const plan = latest(run, "plan");
  const planVersion = plan?.report.planVersion ?? 0;
  const review = latest(run, "review");
  const next: PlanningRun = {
    ...run,
    active: null,
    status: "ready",
    reason: null,
    stepFailures: undefined,
  };
  const add = (state: Partial<PlanningRun>, report: PlanningReport): PlanningRun => ({
    ...next,
    ...state,
    reports: [...run.reports, report],
  });

  switch (stage) {
    case "research": {
      const report = ResearchReport.parse(text);
      validateResearchEvidence(
        report,
        run.reports.map(({ id }) => id),
      );
      return add({ stage: "plan" }, { ...meta, kind: "research", report });
    }
    case "plan": {
      const report = PlanReport.parse(numbered(text, { planVersion: planVersion + 1 }));
      const unchanged =
        plan && review?.report.verdict === "changes_requested" && !meaningfulRevision(run, report);
      return add(
        {
          ...(unchanged
            ? ({ stage: "plan", status: "queued", reason: "revision_needs_evidence" } as const)
            : ({ stage: "review" } as const)),
          planProvider: provider,
          approval: null,
          approvedRepository: null,
        },
        { ...meta, kind: "plan", report },
      );
    }
    case "review": {
      const report = PlanningReviewReport.parse(numbered(text, { planVersion }));
      if (!plan || provider === run.planProvider) {
        return invalid("Review must cover the current plan and use a different provider.");
      }
      const keys = new Set(plan.report.tasks.map((task) => task.taskKey));
      if (report.blockingFindings.some(({ taskKey }) => taskKey !== null && !keys.has(taskKey))) {
        return invalid("A review finding references an unknown task.");
      }
      if (
        report.verdict === "approved" &&
        latest(run, "research")?.report.openQuestions.some(
          ({ id, blocking }) =>
            blocking &&
            !plan.report.questionResolutions.some(
              (resolution) => resolution.questionId === id && resolution.status === "resolved",
            ),
        )
      )
        return invalid("Blocking research questions remain open.");
      const maxRounds = run.maxReviewCycles ?? policy.roundsPerCycle;
      const state: Partial<PlanningRun> =
        report.verdict === "approved"
          ? { stage: "estimate" }
          : run.reviewsDispatched >= maxRounds
            ? { stage: "research", status: "queued", reason: "review_cycle_complete" }
            : report.blockingFindings.some(({ researchQuestion }) => researchQuestion)
              ? { stage: "research" }
              : { stage: "plan" };
      return add(state, { ...meta, kind: "review", report });
    }
    case "estimate": {
      const estimateVersion = (latest(run, "estimate")?.report.estimateVersion ?? 0) + 1;
      const given = PlanningEstimateReport.parse(numbered(text, { planVersion, estimateVersion }));
      const { scopeChangeRequired, ...figures } = given;
      const report: PlanningEstimateReport =
        scopeChangeRequired && fitsBudget(run, given) ? figures : given;
      const required = new Set(plan?.report.tasks.map((task) => task.taskKey));
      if (
        !plan ||
        review?.report.verdict !== "approved" ||
        review.report.planVersion !== plan.report.planVersion ||
        report.costByTaskUsd.length !== required.size ||
        report.costByTaskUsd.some(({ taskKey }) => !required.has(taskKey))
      ) {
        return invalid(
          `Estimate each task of the reviewed plan once: ${[...required].join(", ")}.`,
        );
      }
      if (report.scopeChangeRequired) {
        const state: Partial<PlanningRun> =
          (run.budgetReplans ?? 0) > 0
            ? { stage: "estimate", status: "queued", reason: "budget_scope_change" }
            : {
                stage: "plan",
                budgetReplans: 1,
                reviewsDispatched: 0,
                automaticCycles: 0,
                context: [
                  ...run.context,
                  `Estimator requires a scope revision: ${report.scopeChangeRequired}`,
                ],
              };
        return add(state, { ...meta, kind: "estimate", report });
      }
      if (run.lowerCapThanUsd !== undefined && report.requestedCapUsd >= run.lowerCapThanUsd) {
        return invalid("The new estimate must request a lower cap.");
      }
      if (report.requestedCapUsd < report.estimatedRangeUsd.high) {
        return invalid("The requested cap must cover the high estimate.");
      }
      if (run.targetBudgetUsd !== null && report.requestedCapUsd > run.targetBudgetUsd) {
        return invalid("Estimate exceeds the current budget target.");
      }
      return add(
        { stage: "approval", status: "awaiting_approval", lowerCapThanUsd: undefined },
        { ...meta, kind: "estimate", report },
      );
    }
  }
}

/** The figures decide, not the words: an estimator also writes "None: well within the target". */
function fitsBudget(run: PlanningRun, { estimatedRangeUsd: { high } }: PlanningEstimateReport) {
  return high <= (run.targetBudgetUsd ?? high) && !(high >= (run.lowerCapThanUsd ?? Infinity));
}

function meaningfulRevision(run: PlanningRun, next: PlanReport): boolean {
  const review = latest(run, "review");
  const reviewed = run.reports.find(
    (entry) => entry.kind === "plan" && entry.report.planVersion === review?.report.planVersion,
  );
  if (reviewed?.kind !== "plan") return false;
  const evidence = latest(run, "research");
  const previousEvidence = run.reports.find(
    (report) => report.kind === "research" && reviewed.inputReportIds.includes(report.id),
  );
  const newEvidence =
    evidence && JSON.stringify(evidence.report) !== JSON.stringify(previousEvidence?.report);
  const previous = reviewed.report;
  const task = (plan: PlanReport, key: string) => plan.tasks.find((entry) => entry.taskKey === key);
  return (
    review?.report.blockingFindings.some(
      ({ id, taskKey }) =>
        next.addressedFindingIds.includes(id) &&
        (newEvidence ||
          (taskKey
            ? JSON.stringify(task(previous, taskKey)) !== JSON.stringify(task(next, taskKey))
            : JSON.stringify(planContent(previous)) !== JSON.stringify(planContent(next)))),
    ) ?? false
  );
}

function planContent({ goal, inScope, outOfScope, tasks, risks, questionResolutions }: PlanReport) {
  return { goal, inScope, outOfScope, tasks, risks, questionResolutions };
}

export function nextAutomaticCycle(run: PlanningRun): PlanningRun | undefined {
  if (
    run.status !== "queued" ||
    run.reason !== "review_cycle_complete" ||
    run.automaticCycles >= policy.additionalAutomaticCycles
  )
    return undefined;
  return {
    ...run,
    status: "ready",
    reason: null,
    stage: "research",
    reviewsDispatched: 0,
    automaticCycles: run.automaticCycles + 1,
  };
}

/** Resolve only the exact plan and estimate that the owner authorized. */
export function approvedPlanningInputs(run: PlanningRun) {
  const approval = run.approval;
  const plan = latest(run, "plan");
  const estimate = latest(run, "estimate");
  if (
    !approval ||
    !plan ||
    !estimate ||
    approval.planVersion !== plan.report.planVersion ||
    approval.planVersion !== estimate.report.planVersion ||
    approval.estimateVersion !== estimate.report.estimateVersion ||
    estimate.report.scopeChangeRequired ||
    approval.approvedCapUsd < estimate.report.estimatedRangeUsd.high ||
    approval.approvedCapUsd > estimate.report.requestedCapUsd
  )
    return undefined;
  return { approval, plan: plan.report, estimate: estimate.report };
}

export function decideApproval(
  run: PlanningRun,
  decision: PlanningApprovalDecision,
  repository: string | null,
): PlanningRun {
  const plan = latest(run, "plan")?.report;
  const estimate = latest(run, "estimate")?.report;
  if (
    run.status !== "awaiting_approval" ||
    !estimate ||
    !plan ||
    plan.planVersion !== decision.planVersion ||
    estimate.planVersion !== plan.planVersion ||
    estimate.estimateVersion !== decision.estimateVersion
  ) {
    throw conflict("This approval card has been superseded.", "stale_planning_approval");
  }
  const context = decision.comment ? [...run.context, decision.comment] : run.context;
  if (decision.action === "cancel") return { ...run, context, status: "cancelled" };
  if (decision.action === "approve") {
    if (
      decision.approvedCapUsd > estimate.requestedCapUsd ||
      decision.approvedCapUsd < estimate.estimatedRangeUsd.high
    ) {
      throw conflict(
        "The cap must cover the estimate and stay within the requested cap.",
        "planning_cap",
      );
    }
    if (!run.workspaceOutput && !repository)
      throw conflict("Connect this project to a GitHub repository.", "planning_repository");
    return {
      ...run,
      context,
      stage: run.workspaceOutput ? "document" : "issues",
      status: "ready",
      approvedRepository: run.workspaceOutput ? null : repository,
      approval: {
        id: randomUUID(),
        planVersion: plan.planVersion,
        estimateVersion: estimate.estimateVersion,
        approvedCapUsd: decision.approvedCapUsd,
        approvedAt: new Date().toISOString(),
      },
    };
  }
  if (
    decision.targetBudgetUsd !== undefined &&
    decision.targetBudgetUsd > estimate.requestedCapUsd
  ) {
    throw conflict(
      "The new budget target cannot exceed the current requested cap.",
      "planning_cap",
    );
  }
  if (
    decision.action === "reduce_budget" &&
    (estimate.requestedCapUsd === 0 ||
      (decision.targetBudgetUsd !== undefined &&
        decision.targetBudgetUsd >= estimate.requestedCapUsd))
  ) {
    throw conflict("A budget reduction requires a lower cap.", "planning_cap");
  }
  const direction =
    decision.action === "reduce_budget"
      ? `Owner requested a lower budget than USD ${estimate.requestedCapUsd} for the same tasks and scope.`
      : "Owner requested a revised plan.";
  return {
    ...run,
    context: [...context, direction],
    status: "ready",
    reason: null,
    stage: decision.action === "revise_plan" ? "plan" : "estimate",
    targetBudgetUsd: decision.targetBudgetUsd ?? run.targetBudgetUsd,
    lowerCapThanUsd: decision.action === "reduce_budget" ? estimate.requestedCapUsd : undefined,
    budgetReplans: 0,
    reviewsDispatched: decision.action === "revise_plan" ? 0 : run.reviewsDispatched,
    automaticCycles: decision.action === "revise_plan" ? 0 : run.automaticCycles,
    approval: null,
    approvedRepository: null,
  };
}
