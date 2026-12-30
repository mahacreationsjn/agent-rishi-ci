import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  ParallelSlotState,
  Project,
  RoleTemplateFile,
  TeamReport,
  TeamRun,
  TeamStep,
} from "@agent-rishi/contracts";
import type { RouteTarget } from "../models/routing";
import { chooseFamilies, type OfferedModels } from "./parallel-families";
import { jsonList, numConfidence, splitItems, validReport } from "./parallel-report";
import type { SessionPlanningModels } from "./planning-models";
import { NO_REPORT, oneMore } from "./step-failures";
import { inputTooLarge, tokensOf } from "./team-input";
import { onlyReads, roleSession } from "./team-permissions";
import {
  advanceTeamStep,
  excludedProviders,
  reportInputs,
  SEVERAL_PROVIDERS,
  teamPrompt,
} from "./team-state";

export interface ParallelValidateDeps {
  models: Pick<SessionPlanningModels, "chooseRole" | "startRole" | "retire" | "observe"> &
    Partial<Pick<SessionPlanningModels, "window">>;
  availableModels?: OfferedModels;
  limits: (team: ReturnType<typeof roleSession>) => Array<{ reason: string }>;
  save: (run: TeamRun) => TeamRun;
  get: (id: string) => TeamRun;
  background?: Parameters<typeof teamPrompt>[4];
  log?: (line: string) => void;
}

export interface ValidationDisagreement {
  topic: string;
  stances: Array<{ family: string; model: string | null; stance: string; confidence: number }>;
  detail: string;
}

export interface AggregatedValidationReport {
  consensus: "aligned" | "mixed" | "divergent";
  confidence: number;
  confidenceSpread: number;
  evidence: string[];
  assumptions: string[];
  disagreements: ValidationDisagreement[];
  validators: Array<{
    family: string;
    model: string | null;
    provider: string | null;
    stance: string;
    confidence: number;
    summary: string;
    evidence: string[];
    assumptions: string[];
  }>;
}

/**
 * Normalize all validator outputs into a structured report preserving Evidence, Assumptions,
 * Confidence, and explicit Disagreements (never silently flattening conflicts).
 */
export function aggregateValidationReports(
  slots: readonly ParallelSlotState[],
): AggregatedValidationReport {
  const validators = slots.map((slot) => {
    const fields = slot.report ?? {};
    const stance = String(fields.stance ?? fields.verdict ?? "caution")
      .trim()
      .toLowerCase();
    const confidence = numConfidence(fields.confidence);
    const evidence = splitItems(fields.evidence);
    const assumptions = splitItems(fields.assumptions);
    const summary = String(fields.summary ?? "");
    return {
      family: slot.family,
      model: slot.model,
      provider: slot.provider,
      stance,
      confidence,
      summary,
      evidence,
      assumptions,
      ...(slot.context ? { context: slot.context } : {}),
    };
  });

  const evidence = [...new Set(validators.flatMap((v) => v.evidence))];
  const assumptions = [...new Set(validators.flatMap((v) => v.assumptions))];
  const confidences = validators.map((v) => v.confidence);
  const minConf = confidences.length ? Math.min(...confidences) : 0;
  const maxConf = confidences.length ? Math.max(...confidences) : 0;
  const confidenceSpread = Math.round((maxConf - minConf) * 1000) / 1000;
  const avgConfidence = confidences.length
    ? Math.round((confidences.reduce((a, b) => a + b, 0) / confidences.length) * 1000) / 1000
    : 0;

  const uniqueStances = [...new Set(validators.map((v) => v.stance))];
  const disagreements: ValidationDisagreement[] = [];
  if (uniqueStances.length > 1) {
    disagreements.push({
      topic: "overall_stance",
      stances: validators.map((v) => ({
        family: v.family,
        model: v.model,
        stance: v.stance,
        confidence: v.confidence,
      })),
      detail: `Validators disagreed on stance (${uniqueStances.join(" vs ")})`,
    });
  }
  if (confidenceSpread >= 0.25) {
    disagreements.push({
      topic: "confidence_spread",
      stances: validators.map((v) => ({
        family: v.family,
        model: v.model,
        stance: v.stance,
        confidence: v.confidence,
      })),
      detail: `Confidence spread is ${confidenceSpread} (${minConf}..${maxConf})`,
    });
  }

  const consensus =
    uniqueStances.length > 1
      ? uniqueStances.includes("reject") && uniqueStances.includes("support")
        ? "divergent"
        : "mixed"
      : confidenceSpread >= 0.25
        ? "mixed"
        : "aligned";

  return {
    consensus,
    confidence: avgConfidence,
    confidenceSpread,
    evidence,
    assumptions,
    disagreements,
    validators,
  };
}

function initialSlots(families: readonly string[]): ParallelSlotState[] {
  return families.map((family) => ({
    family,
    model: null,
    provider: null,
    sessionId: null,
    status: "pending",
    report: null,
    error: null,
    counted: false,
  }));
}

function parallelPrompt(
  run: TeamRun,
  step: Extract<TeamStep, { kind: "parallel_validate" }>,
  role: RoleTemplateFile,
  inputs: TeamReport[],
  { family, failures }: ParallelSlotState,
  background: ParallelValidateDeps["background"],
): string {
  return [
    teamPrompt(run, step, role, inputs, background, failures),
    `Independent validator family slot: ${family}. Evaluate independently with Evidence, Assumptions, Confidence (0..1), Stance (support|caution|reject), and Summary. Do not assume other validators agree.`,
  ].join("\n\n");
}

/** A slot whose answer isn't the declared report: asked again, else failed (as `askAgain`). */
function wrongAnswer(
  { failures: before, ...slot }: ParallelSlotState,
  role: RoleTemplateFile,
  { problem, answer }: { problem: string; answer?: unknown },
): ParallelSlotState {
  const failures = onlyReads(role) ? oneMore(before, problem, answer) : undefined;
  const failed = { ...slot, error: "invalid_report", counted: true };
  return failures ? { ...failed, status: "pending", failures } : { ...failed, status: "failed" };
}

/**
 * Drive a `parallel_validate` step: launch distinct model families concurrently, observe them,
 * preserve completed slots across partial failures for idempotent retry, and aggregate once all complete.
 */
export async function driveParallelValidation(
  deps: ParallelValidateDeps,
  run: TeamRun,
  step: Extract<TeamStep, { kind: "parallel_validate" }>,
  role: RoleTemplateFile,
  project: Project,
): Promise<void> {
  const team = roleSession(run, role);
  // Every save wakes the service for another look, so one that changes nothing would never end.
  const save = (next: TeamRun) => {
    if (!isDeepStrictEqual(next, run)) deps.save(next);
  };

  // Only the owner's resume, which makes the run ready, starts a failed one over.
  const slots = (run.parallel ?? initialSlots(step.families)).map(
    (slot): ParallelSlotState =>
      run.status === "ready" && slot.status === "failed" ? { ...slot, status: "pending" } : slot,
  );
  const excluded = excludedProviders(run, step, role);
  let heldCount = 0;

  // 1. Observe any running slots first.
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    if (slot?.status !== "running" || !slot.sessionId) continue;
    const observed = deps.models.observe(slot.sessionId);
    if (observed.state === "held") {
      heldCount++;
      continue;
    }
    if (observed.state === "pending" || observed.state === "started") continue;
    if (observed.state === "missing") {
      slots[i] = { ...slot, status: "pending", sessionId: null };
      continue;
    }
    const compacted = ("compacted" in observed && observed.compacted) || "unknown";
    if (compacted === "input") {
      // The same input wouldn't fit the next time either.
      const { failures: _, ...rest } = slot;
      slots[i] = { ...rest, status: "failed", error: "input_lost", counted: true };
      await deps.models.retire(slot.sessionId);
      continue;
    }
    if (observed.state === "finished") {
      const answer = validReport(role, observed.report, observed.look);
      const { failures: _, ...rest } = slot;
      if (excluded.includes(observed.provider)) {
        const error = "different_provider_required";
        slots[i] = { ...rest, status: "failed", error, counted: true };
      } else if ("problem" in answer) slots[i] = wrongAnswer(slot, role, answer);
      else {
        slots[i] = {
          ...rest,
          status: "completed",
          provider: observed.provider,
          report: answer.report,
          ...(slot.context ? { context: { ...slot.context, compacted } } : {}),
          error: null,
          counted: true,
        };
      }
      await deps.models.retire(slot.sessionId);
      continue;
    }
    if (observed.state === "failed") {
      // Its model was refused, not its work: it starts again where one may run.
      slots[i] =
        observed.reason === "invalid_planning_report"
          ? wrongAnswer(slot, role, { problem: NO_REPORT })
          : {
              ...slot,
              status: observed.tryOtherModel ? "pending" : "failed",
              error: observed.reason,
              counted: slot.counted || observed.counted,
            };
      await deps.models.retire(slot.sessionId);
    }
  }

  if (heldCount > 0 && slots.every((s) => s.status !== "pending")) {
    const reason = deps.limits(team)[0]?.reason ?? "usage_budget";
    save({ ...run, parallel: slots, status: "waiting_budget", reason });
    return;
  }

  // 2. If all slots completed, aggregate and advance step!
  if (slots.every((s) => s.status === "completed")) {
    const agg = aggregateValidationReports(slots);
    const inputs = reportInputs(run, step);
    const aggregatedReport: TeamReport = {
      id: randomUUID(),
      projectId: run.projectId,
      runId: run.id,
      stepId: step.id,
      sessionId: slots[0]?.sessionId ?? randomUUID(),
      roleId: role.id,
      provider: SEVERAL_PROVIDERS,
      schemaVersion: 1,
      inputReportIds: inputs.map((r) => r.id),
      recordedAt: new Date().toISOString(),
      fields: {
        consensus: agg.consensus,
        confidence: agg.confidence,
        confidenceSpread: agg.confidenceSpread,
        evidence: jsonList(agg.evidence),
        assumptions: jsonList(agg.assumptions),
        disagreements: jsonList(agg.disagreements),
        validators: jsonList(agg.validators),
        providers: [...new Set(slots.flatMap((s) => s.provider ?? []))].join(","),
        summary: `Validated across ${slots.length} families (${agg.consensus}; disagreements: ${agg.disagreements.length})`,
      },
    };
    const nextRun = advanceTeamStep({
      ...run,
      status: "ready",
      reason: null,
      parallel: null,
      reports: [...run.reports, aggregatedReport],
    });
    save(nextRun);
    return;
  }

  // 3. If any slot failed (and none are currently running), pause for retry without touching completed slots.
  const hasRunning = slots.some((s) => s.status === "running");
  const pending = slots.filter((s) => s.status === "pending");
  if (!hasRunning && slots.some((s) => s.status === "failed")) {
    save({
      ...run,
      parallel: slots,
      status: "queued",
      reason: "parallel_validation_failed",
    });
    return;
  }

  if (pending.length === 0) {
    save({ ...run, parallel: slots, status: "running", reason: null });
    return;
  }

  // 4. Hold at a limit, else find the provider and models for the slots that start.
  const limit = deps.limits(team)[0];
  if (limit) {
    save({ ...run, parallel: slots, status: "waiting_budget", reason: limit.reason });
    return;
  }
  const selection = chooseFamilies(deps, project, role, {
    team,
    excluded,
    families: pending.map(({ family }) => family),
  });
  if (!("target" in selection)) {
    save({ ...run, parallel: slots, ...selection });
    return;
  }

  const inputs = reportInputs(run, step);
  const toLaunch: Array<{
    index: number;
    slot: ParallelSlotState;
    target: RouteTarget;
    sessionId: string;
    prompt: string;
  }> = [];

  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    if (slot?.status !== "pending") continue;
    const pickedModel = selection.models.get(slot.family)?.id;
    if (!pickedModel) continue;
    const sessionId = randomUUID();
    const target: RouteTarget = { ...selection.target, model: pickedModel };
    const prompt = parallelPrompt(run, step, role, inputs, slot, deps.background);
    const context = { tokens: tokensOf(prompt), window: deps.models.window?.(target) ?? null };
    const tooLarge = inputTooLarge(context, inputs, deps.background);
    if (tooLarge) {
      // With others at work it is one that failed; else the run stops before any starts.
      if (!hasRunning) return save({ ...run, status: "queued", reason: tooLarge });
      slots[i] = { ...slot, status: "failed", error: tooLarge };
      continue;
    }
    slots[i] = {
      ...slot,
      context,
      model: pickedModel,
      provider: target.provider,
      sessionId,
      status: "running",
      error: null,
    };
    toLaunch.push({ index: i, slot, target, sessionId, prompt });
  }

  save({ ...run, parallel: slots, status: "running", reason: null });

  await Promise.allSettled(
    toLaunch.map(async ({ index, slot, target, sessionId, prompt }) => {
      const { family } = slot;
      try {
        await deps.models.startRole(
          {
            sessionId,
            projectId: run.projectId,
            title: `${run.definition.name} · ${role.name} (${family})`.slice(0, 200),
            team,
            prompt,
            commit: run.code?.commit,
          },
          target,
        );
      } catch (error) {
        deps.log?.(`team parallel dispatch ${run.id}/${family}: ${String(error)}`);
        // It started all the same: the next look sees how it goes.
        if (deps.models.observe(sessionId).state !== "missing") return;
        const latest = deps.get(run.id);
        const updated = [...(latest.parallel ?? slots)];
        const cur = updated[index];
        if (cur && cur.sessionId === sessionId) {
          updated[index] = { ...cur, status: "failed", error: String(error) };
          deps.save({ ...latest, parallel: updated });
        }
      }
    }),
  );
}
