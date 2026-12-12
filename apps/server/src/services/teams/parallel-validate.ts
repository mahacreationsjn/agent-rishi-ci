import { randomUUID } from "node:crypto";
import type {
  ModelInfo,
  ParallelSlotState,
  Project,
  RoleTemplateFile,
  TeamReport,
  TeamRun,
  TeamStep,
} from "@agent-rishi/contracts";
import type { RouteTarget } from "../models/routing";
import type { SessionPlanningModels } from "./planning-models";
import { roleSession } from "./team-permissions";
import { advanceTeamStep, reportInputs, teamPrompt } from "./team-state";

export interface ParallelValidateDeps {
  models: Pick<SessionPlanningModels, "chooseRole" | "startRole" | "retire" | "observe">;
  availableModels?: (provider: string, connectionId: string | null) => readonly ModelInfo[];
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

function splitItems(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  return raw
    .split(/\n|;/)
    .map((s) => s.replace(/^[-*\d.)\s]+/, "").trim())
    .filter(Boolean);
}

function numConfidence(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.min(1, Math.max(0, raw > 1 ? raw / 100 : raw));
  }
  if (typeof raw === "string") {
    const parsed = Number.parseFloat(raw);
    if (Number.isFinite(parsed))
      return Math.min(1, Math.max(0, parsed > 1 ? parsed / 100 : parsed));
  }
  return 0.5;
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
  family: string,
): string {
  return [
    teamPrompt(run, step, role, inputs),
    `Independent validator family slot: ${family}. Evaluate independently with Evidence, Assumptions, Confidence (0..1), Stance (support|caution|reject), and Summary. Do not assume other validators agree.`,
  ].join("\n\n");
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
  const limit = deps.limits(team)[0];
  if (limit) {
    if (run.status !== "waiting_budget" || run.reason !== limit.reason) {
      deps.save({ ...run, status: "waiting_budget", reason: limit.reason });
    }
    return;
  }

  const slots = run.parallel ? [...run.parallel] : initialSlots(step.families);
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
      const fields =
        typeof observed.report === "object" && observed.report !== null
          ? (observed.report as ParallelSlotState["report"])
          : { summary: String(observed.report ?? "") };
      slots[i] = {
        ...slot,
        status: "completed",
        provider: observed.provider,
        report: fields,
        error: null,
        counted: true,
      };
      await deps.models.retire(slot.sessionId);
      continue;
    }
    if (observed.state === "failed") {
      slots[i] = {
        ...slot,
        status: "failed",
        error: observed.reason,
        counted: slot.counted || observed.counted,
      };
      await deps.models.retire(slot.sessionId);
    }
  }

  if (heldCount > 0 && slots.every((s) => s.status !== "pending")) {
    deps.save({ ...run, parallel: slots, status: "waiting_budget", reason: "usage_budget" });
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
      provider: "multi-family",
      schemaVersion: 1,
      inputReportIds: inputs.map((r) => r.id),
      recordedAt: new Date().toISOString(),
      fields: {
        consensus: agg.consensus,
        confidence: agg.confidence,
        confidenceSpread: agg.confidenceSpread,
        evidence: JSON.stringify(agg.evidence),
        assumptions: JSON.stringify(agg.assumptions),
        disagreements: JSON.stringify(agg.disagreements),
        validators: JSON.stringify(agg.validators),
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
    deps.save(nextRun);
    return;
  }

  // 3. If any slot failed (and none are currently running or pending), pause for retry without touching completed slots.
  const hasRunning = slots.some((s) => s.status === "running");
  const pendingOrRetry = slots.filter((s) => s.status === "pending" || s.status === "failed");
  if (!hasRunning && slots.some((s) => s.status === "failed") && run.status === "running") {
    deps.save({
      ...run,
      parallel: slots,
      status: "queued",
      reason: "parallel_validation_failed",
    });
    return;
  }

  if (pendingOrRetry.length === 0) {
    deps.save({ ...run, parallel: slots, status: "running", reason: null });
    return;
  }

  // 4. Resolve base route target and distinct runtime models for pending/failed slots.
  const selection = deps.models.chooseRole(project, {
    team,
    excluded: [],
    model: role.model,
  });
  if (!("target" in selection)) {
    deps.save({ ...run, parallel: slots, ...selection });
    return;
  }

  const catalog =
    deps.availableModels?.(selection.target.provider, selection.target.connectionId) ?? [];
  const familyMap = catalog.length > 0 ? selectDistinctFamilyModels(catalog, step.families) : null;
  if (catalog.length > 0 && !familyMap) {
    deps.save({
      ...run,
      parallel: slots,
      status: "waiting_model",
      reason: `missing_distinct_families:${step.families.join(",")}`,
    });
    return;
  }

  const inputs = reportInputs(run, step);
  const toLaunch: Array<{ index: number; family: string; target: RouteTarget; sessionId: string }> =
    [];

  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    if (!slot || (slot.status !== "pending" && slot.status !== "failed")) continue;
    const pickedModel = familyMap?.get(slot.family)?.id ?? slot.model ?? selection.target.model;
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
    toLaunch.push({ index: i, family: slot.family, target, sessionId });
  }

  deps.save({ ...run, parallel: slots, status: "running", reason: null });

  await Promise.allSettled(
    toLaunch.map(async ({ index, family, target, sessionId }) => {
      try {
        await deps.models.startRole(
          {
            sessionId,
            projectId: run.projectId,
            title: `${run.definition.name} · ${role.name} (${family})`.slice(0, 200),
            team,
            prompt: parallelPrompt(run, step, role, inputs, family),
          },
          target,
        );
      } catch (error) {
        deps.log?.(`team parallel dispatch ${run.id}/${family}: ${String(error)}`);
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
