import {
  type BuildHandoffRequest,
  BuildHandoffRequest as BuildHandoffRequestSchema,
  type BuildHandoffResponse,
  type HandoffReportRef,
  type PlanningRun,
  type TeamRun,
} from "@agent-rishi/contracts";
import { and, desc, eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { factoryItems, planningRuns, teamRuns, turns } from "../../db/schema";
import { notFound } from "../errors";
import type { FactoryContext } from "../factory/context";
import { lessonsInBriefs } from "../factory/lessons";
import { NOTES_PATH, ProjectNotes } from "../orchestration/notes";
import type { ProjectService } from "../projects/project-service";
import type { SessionRepo } from "./repo";

export interface ShortTermHandoffDeps {
  db: Db;
  repo: SessionRepo;
  projects: ProjectService;
  /** Where the factory's lessons are read: a brief carries those the factory's own carry. */
  factory: { ctx: FactoryContext };
}

const MAX_ITEM = 260;
/** Most project decisions and lessons in a long-term brief. */
const MAX_DECISIONS = 5;
const MAX_LESSONS = 8;

const clip = (text: string, max = MAX_ITEM) => {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
};

/**
 * Deterministic, zero-model-call handoff brief builder.
 *
 * Uses Rishi's persisted run state, structured reports, and references (`planning_runs`,
 * `team_runs`, `factory_items`, `sessions`) so the brief survives restarts (short-term tier)
 * and keeps token overhead minimal compared to dumping raw reports or transcripts.
 */
export function buildShortTermHandoff(
  deps: ShortTermHandoffDeps,
  raw: BuildHandoffRequest,
): BuildHandoffResponse {
  const req = BuildHandoffRequestSchema.parse(raw);
  const project = deps.projects.get(req.projectId);
  const refs: HandoffReportRef[] = [];
  const rules: string[] = [...(req.rules ?? [])];
  const verified: string[] = [];
  const done: string[] = [...(req.doneCriteria ?? [])];
  let baselineChars = req.task.length;

  // 1. Planning run persisted state & report references
  if (req.planningRunId) {
    const row = deps.db
      .select()
      .from(planningRuns)
      .where(and(eq(planningRuns.id, req.planningRunId), eq(planningRuns.projectId, project.id)))
      .get();
    if (!row)
      throw notFound(`Planning run ${req.planningRunId} not found`, "planning_run_not_found");
    const run = row.run;
    baselineChars += JSON.stringify(run.reports).length + JSON.stringify(run.context).length;
    extractPlanningState(run, refs, rules, verified, done);
  }

  // 2. YAML Team run persisted state & report references
  if (req.teamRunId) {
    const row = deps.db
      .select()
      .from(teamRuns)
      .where(and(eq(teamRuns.id, req.teamRunId), eq(teamRuns.projectId, project.id)))
      .get();
    if (!row) throw notFound(`Team run ${req.teamRunId} not found`, "team_run_not_found");
    const run = row.run;
    baselineChars += JSON.stringify(run.reports).length + JSON.stringify(run.context).length;
    extractTeamState(run, refs, rules, verified, done);
  }

  // 3. Source session persisted state & edited file pointers (never calls utility LLM)
  if (req.sourceSessionId) {
    const found = deps.repo.find(req.sourceSessionId);
    if (!found || found.session.projectId !== project.id) {
      throw notFound(`Session ${req.sourceSessionId} not found`, "session_not_found");
    }
    const s = found.session;
    const rootItems = deps.repo.rootItems(s, ["user_message", "assistant_message", "tool_call"]);
    baselineChars += JSON.stringify(rootItems).length;
    const lastTurn = deps.db
      .select()
      .from(turns)
      .where(eq(turns.sessionId, s.id))
      .orderBy(desc(turns.startedAt))
      .limit(1)
      .get();
    const edits = deps.repo.fileEdits(s.id);
    const editedFiles = edits.flatMap((e) => e.changes.map((c) => c.path));
    const uniqueFiles = [...new Set(editedFiles)].slice(0, 12);
    const statusNote = s.result
      ? `session ${s.id.slice(0, 8)} (${s.result.outcome}): ${clip(s.result.summary, 180)}`
      : `session ${s.id.slice(0, 8)} status=${s.status}${lastTurn ? `, last turn=${lastTurn.status}` : ""}`;
    verified.push(statusNote);
    if (s.checks?.commands.length && done.length === 0) {
      done.push(`Pass project checks: ${s.checks.commands.map((c) => c.command).join(", ")}`);
    }
    refs.push({
      source: "session",
      runId: s.id,
      summary: statusNote,
      pathOrUrl:
        s.pr?.url ?? (uniqueFiles.length ? uniqueFiles.join(", ") : (s.branch ?? undefined)),
    });
  }

  // 4. Factory item persisted state
  if (req.factoryItemId) {
    const row = deps.db
      .select()
      .from(factoryItems)
      .where(and(eq(factoryItems.id, req.factoryItemId), eq(factoryItems.projectId, project.id)))
      .get();
    if (!row)
      throw notFound(`Factory item ${req.factoryItemId} not found`, "factory_item_not_found");
    const item = row.item;
    baselineChars += JSON.stringify(item).length;
    const summary = `factory item ${item.workKey} stage=${item.stage}${item.pr ? ` PR #${item.pr.number}` : ""}${item.note ? `: ${clip(item.note, 140)}` : ""}`;
    verified.push(summary);
    refs.push({
      source: "factory",
      runId: item.id,
      summary,
      pathOrUrl: item.pr?.url ?? item.issue?.url,
    });
  }

  // 5. Tier-specific additions:
  // - temporary: volatile current session context
  // - short-term: ONLY durable task state & report references (no volatile context, no raw lessons dump)
  // - long-term: verified project decisions (.agent-rishi/notes.md) + reusable active factory lessons
  const includeLongTerm = req.includeLongTerm ?? req.tier === "long-term";
  if (includeLongTerm) {
    const notes = new ProjectNotes(deps.projects).read(project.id).trim();
    if (notes) {
      baselineChars += notes.length;
      const decisions = notes
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"));
      // The PM appends to its notes, so the newest are last.
      const newest = decisions.slice(-MAX_DECISIONS);
      rules.push(...newest.map((l) => `Project decision: ${clip(l, 160)}`));
      const left = decisions.length - newest.length;
      if (left > 0) {
        rules.push(
          `${left} earlier project ${left === 1 ? "decision is" : "decisions are"} in ${NOTES_PATH}.`,
        );
      }
    }
    for (const lesson of lessonsInBriefs(deps.factory.ctx, project.id).slice(0, MAX_LESSONS)) {
      baselineChars += lesson.length;
      rules.push(`Lesson: ${clip(lesson, 160)}`);
    }
  }

  const scopeParts = [
    req.workKey ? `workKey=${req.workKey}` : null,
    req.scope?.area ? `area=${req.scope.area}` : null,
    req.scope?.paths?.length ? `paths=${req.scope.paths.join(", ")}` : null,
  ].filter(Boolean);
  const tempLine =
    req.tier === "temporary" && req.temporaryContext?.trim()
      ? `\nSession context: ${clip(req.temporaryContext, 400)}`
      : "";
  const whatToDo =
    `${req.task}${scopeParts.length ? ` (${scopeParts.join("; ")})` : ""}${tempLine}`.trim();

  if (rules.length === 0) {
    rules.push(
      project.isGitRepo
        ? "Work inside the assigned worktree and keep changes scoped to the task."
        : "Work directly in the project folder and keep changes scoped to the task.",
    );
  }
  const rulesText = rules.map((r) => `- ${r}`).join("\n");

  const lastVerified =
    verified.length > 0
      ? verified.map((v) => `- ${v}`).join("\n")
      : "- No prior verification report recorded yet.";

  if (done.length === 0) {
    done.push("Complete the requested task, verify checks/tests, and report concise evidence.");
  }
  const doneCriteria = done.map((d) => `- ${d}`).join("\n");

  const evidence =
    refs.length > 0
      ? refs
          .map((r) => {
            const loc = [r.reportId ? `report:${r.reportId}` : null, r.version, r.pathOrUrl]
              .filter(Boolean)
              .join(" · ");
            return `- [${r.source}:${r.runId.slice(0, 8)}] ${r.summary}${loc ? ` (${loc})` : ""}`;
          })
          .join("\n")
      : "- No external report references attached.";

  const brief = [
    `## What to do\n${whatToDo}`,
    `## Rules\n${rulesText}`,
    `## Last verified\n${lastVerified}`,
    `## Done criteria\n${doneCriteria}`,
    `## Evidence\n${evidence}`,
  ].join("\n\n");

  const briefChars = brief.length;
  const effectiveBaseline = Math.max(baselineChars, briefChars);
  const savedChars = Math.max(0, effectiveBaseline - briefChars);
  const savedPercent =
    effectiveBaseline > 0 ? Math.round((savedChars / effectiveBaseline) * 1000) / 10 : 0;

  return {
    brief,
    sections: {
      whatToDo,
      rules: rulesText,
      lastVerified,
      doneCriteria,
      evidence,
    },
    metrics: {
      tier: req.tier,
      briefChars,
      estimatedTokens: Math.ceil(briefChars / 4),
      baselineChars: effectiveBaseline,
      savedChars,
      savedPercent,
      reportRefsCount: refs.length,
      modelCalls: 0,
    },
    refs,
  };
}

function extractPlanningState(
  run: PlanningRun,
  refs: HandoffReportRef[],
  rules: string[],
  verified: string[],
  done: string[],
): void {
  const latestResearch = run.reports.findLast((r) => r.kind === "research");
  const latestPlan = run.reports.findLast((r) => r.kind === "plan");
  const latestReview = run.reports.findLast((r) => r.kind === "review");
  const latestEstimate = run.reports.findLast((r) => r.kind === "estimate");

  if (latestResearch && latestResearch.kind === "research") {
    for (const c of latestResearch.report.constraints.slice(0, 4)) rules.push(clip(c, 160));
    refs.push({
      source: "planning",
      runId: run.id,
      reportId: latestResearch.id,
      roleId: latestResearch.roleId,
      summary: `Research (${latestResearch.report.findings.length} findings)`,
      pathOrUrl: latestResearch.report.findings[0]?.evidenceRefs[0],
    });
  }
  if (latestPlan && latestPlan.kind === "plan") {
    for (const task of latestPlan.report.tasks.slice(0, 5)) {
      if (done.length < 10) {
        done.push(`${task.taskKey}: ${clip(task.acceptanceCriteria[0] ?? task.title, 150)}`);
      }
    }
    refs.push({
      source: "planning",
      runId: run.id,
      reportId: latestPlan.id,
      roleId: latestPlan.roleId,
      version: `plan v${latestPlan.report.planVersion}`,
      summary: `Plan v${latestPlan.report.planVersion}: ${clip(latestPlan.report.goal, 120)}`,
    });
  }
  if (latestReview && latestReview.kind === "review") {
    verified.push(
      `Planning review (plan v${latestReview.report.planVersion}): ${latestReview.report.verdict} — ${clip(latestReview.report.summary, 150)}`,
    );
    refs.push({
      source: "planning",
      runId: run.id,
      reportId: latestReview.id,
      roleId: latestReview.roleId,
      version: `plan v${latestReview.report.planVersion}`,
      summary: `Review ${latestReview.report.verdict}`,
    });
  } else {
    verified.push(`Planning stage=${run.stage}, status=${run.status}`);
  }
  if (latestEstimate && latestEstimate.kind === "estimate") {
    verified.push(
      `Budget estimate v${latestEstimate.report.estimateVersion}: $${latestEstimate.report.estimatedRangeUsd.low}–$${latestEstimate.report.estimatedRangeUsd.high} (cap $${latestEstimate.report.requestedCapUsd})`,
    );
    refs.push({
      source: "planning",
      runId: run.id,
      reportId: latestEstimate.id,
      roleId: latestEstimate.roleId,
      version: `est v${latestEstimate.report.estimateVersion}`,
      summary: `Cap $${latestEstimate.report.requestedCapUsd}`,
    });
  }
  if (run.workspaceOutput?.path) {
    refs.push({
      source: "planning",
      runId: run.id,
      summary: "Approved workspace plan",
      pathOrUrl: run.workspaceOutput.path,
    });
  }
}

function extractTeamState(
  run: TeamRun,
  refs: HandoffReportRef[],
  rules: string[],
  verified: string[],
  done: string[],
): void {
  const latestReport = run.reports.at(-1);
  if (latestReport) {
    const fieldSummary = Object.entries(latestReport.fields)
      .slice(0, 3)
      .map(([k, v]) => `${k}=${clip(String(v), 80)}`)
      .join(", ");
    verified.push(
      `Team "${run.definition.name}" step ${latestReport.stepId} (${latestReport.roleId}): ${fieldSummary}`,
    );
  } else {
    verified.push(`Team "${run.definition.name}" step=${run.step}, status=${run.status}`);
  }
  const currentStep = run.definition.steps[run.step];
  if (currentStep && "approveField" in currentStep && done.length === 0) {
    done.push(`Review loop requires \`${currentStep.approveField}=true\`.`);
  }
  for (const r of run.reports.slice(-4)) {
    refs.push({
      source: "team",
      runId: run.id,
      reportId: r.id,
      stepId: r.stepId,
      roleId: r.roleId,
      summary: `${r.roleId} report`,
      pathOrUrl: `session:${r.sessionId}`,
    });
  }
  if (run.definition.budget?.limitUsd) {
    rules.push(`Team budget limit: $${run.definition.budget.limitUsd} USD`);
  }
}
