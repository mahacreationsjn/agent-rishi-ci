import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  Capability,
  ModelInfo,
  ParallelSlotState,
  Project,
  RoleTemplateFile,
  TeamReport,
  TeamRun,
  TeamStep,
} from "@agent-rishi/contracts";
import type { RouteTarget } from "../models/routing";
import { jsonList, numConfidence, splitItems, validReport } from "./parallel-report";
import type { SessionPlanningModels } from "./planning-models";
import { NO_REPORT, oneMore } from "./step-failures";
import { onlyReads, roleSession } from "./team-permissions";
import {
  advanceTeamStep,
  excludedProviders,
  reportInputs,
  SEVERAL_PROVIDERS,
  teamPrompt,
} from "./team-state";

/** The models a target's source offers that may do the work of a capability. */
export type OfferedModels = (
  provider: string,
  connectionId: string | null,
  capability: Capability,
) => readonly ModelInfo[];

export interface ParallelValidateDeps {
  models: Pick<SessionPlanningModels, "chooseRole" | "startRole" | "retire" | "observe">;
  availableModels?: OfferedModels;
  limits: (team: ReturnType<typeof roleSession>) => Array<{ reason: string }>;
  save: (run: TeamRun) => TeamRun;
  get: (id: string) => TeamRun;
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

const FAMILY_MATCHERS: Record<string, (id: string) => boolean> = {
  gpt: (id) =>
    id.includes("gpt") || id.startsWith("o1") || id.startsWith("o3") || id.startsWith("o4"),
  claude: (id) =>
    id.includes("claude") || id.includes("sonnet") || id.includes("opus") || id.includes("haiku"),
  glm: (id) => id.includes("glm") || id.includes("zhipu"),
  gemini: (id) => id.includes("gemini"),
  sarvam: (id) => id.includes("sarvam"),
};

/** Match a runtime model ID to a model family name without hardcoding specific model versions. */
export function modelMatchesFamily(modelId: string, family: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  const fam = family.trim().toLowerCase();
  const matcher = FAMILY_MATCHERS[fam];
  if (matcher) return matcher(normalized);
  return normalized.includes(fam);
}

/**
 * Select one distinct runtime model per requested family from the live catalog.
 * Returns `null` if any requested family has no distinct available model.
 */
export function selectDistinctFamilyModels(
  catalog: readonly ModelInfo[],
  families: readonly string[],
): Map<string, ModelInfo> | null {
  const chosen = new Map<string, ModelInfo>();
  const usedIds = new Set<string>();
  for (const family of families) {
    const match = catalog.find((m) => !usedIds.has(m.id) && modelMatchesFamily(m.id, family));
    if (!match) return null;
    chosen.set(family, match);
    usedIds.add(match.id);
  }
  return chosen;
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
): string {
  return [
    teamPrompt(run, step, role, inputs, failures?.problem),
    `Independent validator family slot: ${family}. Evaluate independently with Evidence, Assumptions, Confidence (0..1), Stance (support|caution|reject), and Summary. Do not assume other validators agree.`,
  ].join("\n\n");
}

/**
 * The first provider that has a model of every family, with those models. One that lacks a family
 * is passed over: a session must never stand for a family its model isn't of.
 */
function chooseFamilies(
  deps: ParallelValidateDeps,
  project: Project,
  role: RoleTemplateFile,
  request: { team: ReturnType<typeof roleSession>; excluded: string[]; families: string[] },
): { target: RouteTarget; models: Map<string, ModelInfo> } | Pick<TeamRun, "status" | "reason"> {
  const { team, excluded, families } = request;
  const lacking: string[] = [];
  for (;;) {
    const selection = deps.models.chooseRole(project, {
      team,
      excluded: [...excluded, ...lacking],
      model: role.model,
    });
    if ("target" in selection) {
      const { target } = selection;
      const offered =
        deps.availableModels?.(target.provider, target.connectionId, role.model.capability) ?? [];
      const models = selectDistinctFamilyModels(offered, families);
      if (models) return { target, models };
      if (!lacking.includes(target.provider)) {
        lacking.push(target.provider);
        continue;
      }
    } else if (!lacking.length || selection.status !== "waiting_model") return selection;
    return {
      status: "waiting_model",
      reason: `missing_distinct_families:${families.join(",")}`,
    };
  }
}

/** A slot whose answer isn't the declared report: asked again, else failed (as `askAgain`). */
function wrongAnswer(
  { failures: before, ...slot }: ParallelSlotState,
  role: RoleTemplateFile,
  problem: string,
): ParallelSlotState {
  const failures = onlyReads(role) ? oneMore(before, problem) : undefined;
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

  const slots = run.parallel ? [...run.parallel] : initialSlots(step.families);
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
    if (observed.state === "finished") {
      const answer = validReport(role, observed.report);
      const { failures: _, ...rest } = slot;
      if (excluded.includes(observed.provider)) {
        const error = "different_provider_required";
        slots[i] = { ...rest, status: "failed", error, counted: true };
      } else if ("problem" in answer) slots[i] = wrongAnswer(slot, role, answer.problem);
      else {
        slots[i] = {
          ...rest,
          status: "completed",
          provider: observed.provider,
          report: answer.report,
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
          ? wrongAnswer(slot, role, NO_REPORT)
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

  // 3. If any slot failed (and none are currently running or pending), pause for retry without touching completed slots.
  const hasRunning = slots.some((s) => s.status === "running");
  // A failed one starts again only once the run was paused for it and resumed: with others still
  // running it would otherwise start over at every look, without end.
  const mayRetry = run.status !== "running";
  const starts = (s: ParallelSlotState) =>
    s.status === "pending" || (s.status === "failed" && mayRetry);
  const pendingOrRetry = slots.filter(starts);
  if (!hasRunning && slots.some((s) => s.status === "failed") && run.status === "running") {
    save({
      ...run,
      parallel: slots,
      status: "queued",
      reason: "parallel_validation_failed",
    });
    return;
  }

  if (pendingOrRetry.length === 0) {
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
    families: pendingOrRetry.map(({ family }) => family),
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
  }> = [];

  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    if (!slot || !starts(slot)) continue;
    const pickedModel = selection.models.get(slot.family)?.id;
    if (!pickedModel) continue;
    const sessionId = randomUUID();
    const target: RouteTarget = { ...selection.target, model: pickedModel };
    slots[i] = {
      ...slot,
      model: pickedModel,
      provider: target.provider,
      sessionId,
      status: "running",
      error: null,
    };
    toLaunch.push({ index: i, slot, target, sessionId });
  }

  save({ ...run, parallel: slots, status: "running", reason: null });

  await Promise.allSettled(
    toLaunch.map(async ({ index, slot, target, sessionId }) => {
      const { family } = slot;
      try {
        await deps.models.startRole(
          {
            sessionId,
            projectId: run.projectId,
            title: `${run.definition.name} · ${role.name} (${family})`.slice(0, 200),
            team,
            prompt: parallelPrompt(run, step, role, inputs, slot),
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
