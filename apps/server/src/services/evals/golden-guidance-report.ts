import type { GuidanceArm, GuidanceRun } from "./golden-guidance";
import { seeded, spentUsd } from "./golden-guidance";

/** What a guidance measurement shows, and whether the guidance should go on (docs/evals.md). */

/** Every figure is measured on its own: none stands for another. */
export const FIGURES = {
  "Production lines added": (r) => r.size.production.added,
  "Production lines changed": (r) => r.size.production.added + r.size.production.removed,
  "Test lines added": (r) => r.size.tests.added,
  "Cost (USD)": (r) => r.result.costUsd,
  "Input tokens": (r) =>
    r.result.tokens.inputTokens +
    r.result.tokens.cacheReadTokens +
    r.result.tokens.cacheWriteTokens,
  "Output tokens": (r) => r.result.tokens.outputTokens,
  "Time (s)": (r) => r.result.durationMs / 1000,
} satisfies Record<string, (run: GuidanceRun) => number>;
export type Figure = keyof typeof FIGURES;

export interface Compared {
  current: number;
  guided: number;
  /** Guided over current: the geometric mean of the tasks' ratios. */
  ratio: number;
  /** Its 95% interval, from resampling the tasks. */
  low: number;
  high: number;
}

export interface GuidanceSummary {
  pairs: number;
  passed: Record<GuidanceArm, number>;
  /** Pairs of which one side passed only. */
  onlyPassed: Record<GuidanceArm, number>;
  regressed: Record<GuidanceArm, number>;
  regressionsUnknown: Record<GuidanceArm, number>;
  addedDependencies: Record<GuidanceArm, string[]>;
  figures: Record<Figure, Compared>;
  spentUsd: number;
  recommend: boolean;
  reasons: string[];
}

const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);

function compare(byTask: { current: number; guided: number }[]): Compared {
  const logs = byTask.map((t) => Math.log((t.guided + 1e-9) / (t.current + 1e-9)));
  const random = seeded(1);
  const means = Array.from({ length: 4_000 }, () =>
    mean(logs.map(() => logs[Math.floor(random() * logs.length)] as number)),
  ).sort((a, b) => a - b);
  return {
    current: mean(byTask.map((t) => t.current)),
    guided: mean(byTask.map((t) => t.guided)),
    ratio: Math.exp(mean(logs)),
    low: Math.exp(means[Math.floor(means.length * 0.025)] ?? 0),
    high: Math.exp(means[Math.floor(means.length * 0.975)] ?? 0),
  };
}

/** The runs done both ways, side by side. */
export function pairsOf(runs: readonly GuidanceRun[]): Record<GuidanceArm, GuidanceRun>[] {
  return runs
    .filter((r) => r.arm === "current")
    .flatMap((current) => {
      const guided = runs.find(
        (r) =>
          r.arm === "guided" &&
          r.repeat === current.repeat &&
          r.result.taskId === current.result.taskId,
      );
      return guided ? [{ current, guided }] : [];
    });
}

/**
 * The rule was set before anything was measured. The guidance is worth switching on when all of it
 * was done; no fewer runs passed and no more broke the project's tests or added a dependency; it
 * wrote no fewer tests to speak of; and the code or the cost is surely less, without the other
 * being clearly more.
 */
export function summarizeGuidance(runs: readonly GuidanceRun[], planned: number): GuidanceSummary {
  const pairs = pairsOf(runs);
  const both = <T>(of: (arm: GuidanceArm) => T) => ({
    current: of("current"),
    guided: of("guided"),
  });
  const side = (arm: GuidanceArm) => pairs.map((p) => p[arm]);
  const passed = both((arm) => side(arm).filter((r) => r.result.passed).length);
  const regressed = both((arm) => side(arm).filter((r) => r.regressions?.length).length);
  const addedDependencies = both((arm) => side(arm).flatMap((r) => r.addedDependencies));
  const taskIds = [...new Set(pairs.map((p) => p.current.result.taskId))];
  const figures = Object.fromEntries(
    Object.entries(FIGURES).map(([name, of]) => {
      // A task may have no such lines: one more on both sides gives it a ratio too.
      const add = name.includes("lines") ? 1 : 0;
      const byTask = taskIds.map((id) => {
        const own = pairs.filter((p) => p.current.result.taskId === id);
        return both((arm) => mean(own.map((p) => of(p[arm]))) + add);
      });
      const c = compare(byTask);
      return [name, { ...c, current: c.current - add, guided: c.guided - add }];
    }),
  ) as Record<Figure, Compared>;
  const code = figures["Production lines added"];
  const cost = figures["Cost (USD)"];
  const tests = figures["Test lines added"];
  const reasons = [
    runs.length < planned && `Only ${runs.length} of ${planned} runs were done`,
    passed.guided < passed.current && "Fewer runs passed with the guidance",
    regressed.guided > regressed.current && "More runs broke the project's own tests with it",
    addedDependencies.guided.length > addedDependencies.current.length &&
      "More dependencies were added with it",
    tests.high < 1 && "Fewer test lines were written with it",
    code.high >= 1 && cost.high >= 1 && "Neither less code nor a lower cost is sure",
    code.low > 1 && "More code was written with it",
    cost.low > 1 && "It cost more",
  ].filter((r): r is string => typeof r === "string");
  return {
    pairs: pairs.length,
    passed,
    onlyPassed: {
      current: pairs.filter((p) => p.current.result.passed && !p.guided.result.passed).length,
      guided: pairs.filter((p) => !p.current.result.passed && p.guided.result.passed).length,
    },
    regressed,
    regressionsUnknown: both((arm) => side(arm).filter((r) => r.regressions === null).length),
    addedDependencies,
    figures,
    spentUsd: spentUsd(runs),
    recommend: pairs.length > 0 && reasons.length === 0,
    reasons,
  };
}

const number = (n: number) =>
  n >= 1_000 ? Math.round(n).toLocaleString("en-US") : n >= 10 ? n.toFixed(1) : n.toFixed(4);
const change = (ratio: number) =>
  `${ratio >= 1 ? "+" : "−"}${Math.abs((ratio - 1) * 100).toFixed(0)}%`;

/** The measurement as Markdown: the figures, then every task. */
export function guidanceReport(runs: readonly GuidanceRun[], planned: number): string {
  const s = summarizeGuidance(runs, planned);
  const of = (arm: GuidanceArm) => `${s.passed[arm]} of ${s.pairs}`;
  const taskIds = [...new Set(runs.map((r) => r.result.taskId))].sort();
  const cell = (id: string, arm: GuidanceArm, value: (r: GuidanceRun) => number) =>
    number(mean(runs.filter((r) => r.result.taskId === id && r.arm === arm).map(value)));
  const passes = (id: string, arm: GuidanceArm) => {
    const own = runs.filter((r) => r.result.taskId === id && r.arm === arm);
    return `${own.filter((r) => r.result.passed).length}/${own.length}`;
  };
  return [
    "| | Current rules | With the guidance |",
    "|---|---|---|",
    `| Passed every check | ${of("current")} | ${of("guided")} |`,
    `| Passed where the other failed | ${s.onlyPassed.current} | ${s.onlyPassed.guided} |`,
    `| Broke the project's own tests | ${s.regressed.current} | ${s.regressed.guided} |`,
    `| Not known whether it did | ${s.regressionsUnknown.current} | ${s.regressionsUnknown.guided} |`,
    `| Dependencies added | ${s.addedDependencies.current.length} | ${s.addedDependencies.guided.length} |`,
    "",
    "| Mean per run | Current rules | With the guidance | Change | 95% interval |",
    "|---|---|---|---|---|",
    ...Object.entries(s.figures).map(
      ([name, f]) =>
        `| ${name} | ${number(f.current)} | ${number(f.guided)} | ${change(f.ratio)} | ${change(f.low)} to ${change(f.high)} |`,
    ),
    "",
    "| Task | Passed | Production lines added | Test lines added | Cost (USD) | Time (s) |",
    "|---|---|---|---|---|---|",
    ...taskIds.map((id) => {
      const two = (v: (r: GuidanceRun) => number) =>
        `${cell(id, "current", v)} / ${cell(id, "guided", v)}`;
      return `| \`${id}\` | ${passes(id, "current")} / ${passes(id, "guided")} | ${two(FIGURES["Production lines added"])} | ${two(FIGURES["Test lines added"])} | ${two(FIGURES["Cost (USD)"])} | ${two(FIGURES["Time (s)"])} |`;
    }),
    "",
    `Runs: ${runs.length} of ${planned}, $${s.spentUsd.toFixed(2)}. Switch it on: **${s.recommend ? "yes" : "no"}**${s.reasons.length ? ` (${s.reasons.join("; ")})` : ""}.`,
    "",
  ].join("\n");
}
