import type {
  FactoryItem,
  FactoryScorecardRow,
  FactoryTuning,
  Project,
} from "@agent-rishi/contracts";
import { type AgentWanted, builderWanted } from "./agent-choice";
import type { FactoryContext } from "./context";
import { buildScorecard } from "./scorecard";

/**
 * Complexity and scorecard-aware builder routing (Phase M4).
 *
 * Uses task complexity and historical scorecard cost-per-first-pass-merge to guide automatic
 * (`builderProvider === "auto"`) builder selection without ever overriding explicit user choices,
 * softening planner validation, or compromising independent cross-provider review separation.
 */

export type TaskComplexity = "low" | "standard" | "high";

export type ComplexityTarget = Pick<
  FactoryItem,
  "type" | "title" | "summary" | "area" | "largeChange" | "investigation"
>;

export interface CostAwareBuilderResult {
  wanted: AgentWanted;
  complexity: TaskComplexity;
  source: "explicit" | "scorecard" | "default";
  reason: string | null;
}

const HIGH_COMPLEXITY_RE =
  /\b(security|sandbox|isolation|auth|authentication|authorization|credential|token|secret|migration|schema|architecture|billing|budget|workflow|race|concurren\w*|deadlock|encryption|permission|privilege|kernel|namespace)\b/i;

const LOW_COMPLEXITY_RE =
  /\b(typo|typos|readme|changelog|comment|comments|docstring|docstrings|format|formatting|lint fix|docs)\b/i;

const LIGHTWEIGHT_MODEL_RE = /(mini|haiku|flash|lite|nano|small)/i;

/** Classify a factory item into low, standard, or high routing complexity. */
export function classifyTaskComplexity(item: ComplexityTarget): TaskComplexity {
  const haystack = [
    item.title,
    item.summary,
    item.area,
    item.investigation?.summary,
    item.investigation?.details,
  ]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .join(" ");

  if (item.largeChange !== null && item.largeChange !== undefined) return "high";
  if (HIGH_COMPLEXITY_RE.test(haystack)) return "high";
  if (item.type === "docs") return "low";
  if (LOW_COMPLEXITY_RE.test(haystack)) return "low";
  return "standard";
}

function effectiveFirstPassRate(row: FactoryScorecardRow): number {
  if (typeof row.firstPassRate === "number") return row.firstPassRate;
  return row.merged > 0 ? row.firstPass / row.merged : 0;
}

function effectiveCostPerFirstPass(row: FactoryScorecardRow): number | null {
  if (row.costUsd === 0 && row.unpricedTurns > 0) return null;
  if (typeof row.costPerFirstPassMergeUsd === "number") return row.costPerFirstPassMergeUsd;
  if (row.firstPass > 0) return row.costUsd / row.firstPass;
  return null;
}

function effectiveCostPerMerge(row: FactoryScorecardRow): number | null {
  if (row.costUsd === 0 && row.unpricedTurns > 0) return null;
  if (typeof row.costPerMergeUsd === "number") return row.costPerMergeUsd;
  return row.merged > 0 ? row.costUsd / row.merged : null;
}

function isLightweightModel(model: string | null): boolean {
  return typeof model === "string" && LIGHTWEIGHT_MODEL_RE.test(model);
}

/**
 * Rank candidate builder scorecard rows for a given task complexity.
 *
 * - `high`: favors reliability first (highest `firstPassRate`, requiring `firstPass > 0` and at
 *   least 50% first-pass rate), breaking ties by lowest cost per first-pass merge.
 * - `low`: favors lowest verified cost per first-pass/merge, breaking ties toward lightweight models.
 * - `standard`: favors rows with first-pass merges sorted by lowest `costPerFirstPassMergeUsd`,
 *   breaking ties by higher `firstPassRate` and lower `costPerMergeUsd`.
 */
export function rankByScorecardCostEfficiency(
  rows: readonly FactoryScorecardRow[],
  opts: {
    complexity: TaskComplexity;
    availableProviders?: readonly string[];
    minHighFirstPassRate?: number;
  },
): FactoryScorecardRow[] {
  const minRate = opts.minHighFirstPassRate ?? 0.5;
  const available = opts.availableProviders ? new Set(opts.availableProviders) : null;

  const eligible = rows.filter((row) => {
    if (!row.builder || row.merged <= 0) return false;
    if (available && !available.has(row.builder.provider)) return false;
    if (opts.complexity === "high") {
      return row.firstPass > 0 && effectiveFirstPassRate(row) >= minRate;
    }
    return true;
  });

  return [...eligible].sort((a, b) => {
    const rateA = effectiveFirstPassRate(a);
    const rateB = effectiveFirstPassRate(b);
    const fpCostA = effectiveCostPerFirstPass(a);
    const fpCostB = effectiveCostPerFirstPass(b);
    const mergeCostA = effectiveCostPerMerge(a);
    const mergeCostB = effectiveCostPerMerge(b);

    if (opts.complexity === "high") {
      if (rateB !== rateA) return rateB - rateA;
      return (fpCostA ?? Number.POSITIVE_INFINITY) - (fpCostB ?? Number.POSITIVE_INFINITY);
    }

    if (opts.complexity === "low") {
      const costA = fpCostA ?? mergeCostA ?? Number.POSITIVE_INFINITY;
      const costB = fpCostB ?? mergeCostB ?? Number.POSITIVE_INFINITY;
      if (costA !== costB) return costA - costB;
      const lightA = isLightweightModel(a.builder?.model ?? null) ? 0 : 1;
      const lightB = isLightweightModel(b.builder?.model ?? null) ? 0 : 1;
      if (lightA !== lightB) return lightA - lightB;
      return rateB - rateA;
    }

    // Standard tasks: prefer proven first-pass builders ranked by cost per first-pass merge.
    const hasFirstA = a.firstPass > 0 ? 0 : 1;
    const hasFirstB = b.firstPass > 0 ? 0 : 1;
    if (hasFirstA !== hasFirstB) return hasFirstA - hasFirstB;
    const costA = fpCostA ?? mergeCostA ?? Number.POSITIVE_INFINITY;
    const costB = fpCostB ?? mergeCostB ?? Number.POSITIVE_INFINITY;
    if (costA !== costB) return costA - costB;
    if (rateB !== rateA) return rateB - rateA;
    return (mergeCostA ?? Number.POSITIVE_INFINITY) - (mergeCostB ?? Number.POSITIVE_INFINITY);
  });
}

/**
 * Choose a builder provider and model while respecting explicit user settings.
 * Only routes automatically when `tuning.builderProvider === "auto"` (and for docs when
 * `docsBuilderProvider` is unset).
 */
export function selectCostAwareBuilder(input: {
  item: ComplexityTarget;
  tuning: Pick<
    FactoryTuning,
    "builderProvider" | "builderModel" | "docsBuilderProvider" | "docsBuilderModel"
  >;
  scorecardRows?: readonly FactoryScorecardRow[];
  availableProviders?: readonly string[];
}): CostAwareBuilderResult {
  const complexity = classifyTaskComplexity(input.item);
  const defaultWanted = builderWanted(input.item, input.tuning);

  if (input.item.type === "docs" && input.tuning.docsBuilderProvider) {
    return { wanted: defaultWanted, complexity, source: "explicit", reason: null };
  }
  if (input.tuning.builderProvider !== "auto") {
    return { wanted: defaultWanted, complexity, source: "explicit", reason: null };
  }
  if (!input.scorecardRows?.length) {
    return { wanted: defaultWanted, complexity, source: "default", reason: null };
  }

  const ranked = rankByScorecardCostEfficiency(input.scorecardRows, {
    complexity,
    availableProviders: input.availableProviders,
  });
  const best = ranked[0];
  if (!best?.builder) {
    return { wanted: defaultWanted, complexity, source: "default", reason: null };
  }

  const metric =
    best.costPerFirstPassMergeUsd !== undefined && best.costPerFirstPassMergeUsd !== null
      ? `$${best.costPerFirstPassMergeUsd.toFixed(2)}/1st-pass`
      : best.costPerMergeUsd !== null
        ? `$${best.costPerMergeUsd.toFixed(2)}/merge`
        : `${Math.round(effectiveFirstPassRate(best) * 100)}% 1st-pass`;

  return {
    wanted: {
      provider: best.builder.provider,
      model: best.builder.model,
    },
    complexity,
    source: "scorecard",
    reason: `Complexity=${complexity}; scorecard selected ${best.builder.provider}${best.builder.model ? `/${best.builder.model}` : ""} (${metric})`,
  };
}

/**
 * Resolve the wanted builder for `startBuilder` in the factory loop, falling back cleanly to
 * `builderWanted(item, tuning)` whenever scorecard history is empty or unavailable.
 */
export async function resolveBuilderWanted(
  ctx: FactoryContext,
  project: Project,
  item: FactoryItem,
  tuning: FactoryTuning,
): Promise<AgentWanted> {
  const defaultWanted = builderWanted(item, tuning);
  if (defaultWanted.provider !== "auto") return defaultWanted;
  try {
    const card = await buildScorecard(ctx, project.id, 30);
    return selectCostAwareBuilder({
      item,
      tuning,
      scorecardRows: card.builders,
      availableProviders: ctx.sessions.providers(),
    }).wanted;
  } catch {
    return defaultWanted;
  }
}
