import {
  evaluateScopeDeviation,
  type FactoryItem,
  type Investigation,
  type ScopeDeviationReport,
  type SpecScopeFields,
} from "@agent-rishi/contracts";
import type { FactoryPr } from "./github-port";
import { changedPaths } from "./policy";

export const ANALYZE_SCOPE_GUIDANCE =
  "Also populate optional `affectedModules`, `dependencies` (`[]` if no dependency changes), `regressionRisks`, and `outOfScopeFiles` when clear.";

/** Copies defined structured-scope arrays from an analysis report onto an `Investigation`. */
export function pickSpecScope(raw: Partial<SpecScopeFields>): Partial<SpecScopeFields> {
  const out: Partial<SpecScopeFields> = {};
  if (raw.affectedModules?.length) out.affectedModules = raw.affectedModules;
  if (raw.dependencies !== undefined) out.dependencies = raw.dependencies;
  if (raw.regressionRisks?.length) out.regressionRisks = raw.regressionRisks;
  if (raw.outOfScopeFiles?.length) out.outOfScopeFiles = raw.outOfScopeFiles;
  return out;
}

/** Formats structured scope metadata as concise markdown bullets for issue comments. */
export function formatSpecScopeMarkdown(
  scope: Partial<SpecScopeFields> | null | undefined,
): string {
  if (!scope) return "";
  const lines: string[] = [];
  if (scope.affectedModules?.length) {
    lines.push(`**Affected modules**: ${scope.affectedModules.map((m) => `\`${m}\``).join(", ")}`);
  }
  if (scope.dependencies !== undefined) {
    lines.push(
      `**Dependencies**: ${scope.dependencies.length > 0 ? scope.dependencies.join(", ") : "none"}`,
    );
  }
  if (scope.regressionRisks?.length) {
    lines.push(`**Regression risks**: ${scope.regressionRisks.join("; ")}`);
  }
  if (scope.outOfScopeFiles?.length) {
    lines.push(`**Out of scope**: ${scope.outOfScopeFiles.map((f) => `\`${f}\``).join(", ")}`);
  }
  return lines.join("\n");
}

/** Formats structured scope metadata into a prompt guardrail block for builders and reviewers. */
export function formatSpecScopePromptBlock(
  investigation: Investigation | null | undefined,
): string {
  const md = formatSpecScopeMarkdown(investigation);
  if (!md) return "";
  return [
    "<scope>",
    md,
    "Stay within declared scope. Modifying `outOfScopeFiles` or undeclared dependencies escalates PR review.",
    "</scope>",
  ].join("\n");
}

/** Checks a PR's changed + renamed paths against the item's approved spec scope. */
export function evaluatePrScopeDeviation(
  item: Pick<FactoryItem, "investigation">,
  pr: Pick<FactoryPr, "files" | "renamedFrom">,
): ScopeDeviationReport {
  const inv = item.investigation;
  if (!inv) {
    return {
      outOfScopeHits: [],
      dependencyManifestHits: [],
      hasDeviation: false,
      summary: "No investigation scope recorded.",
    };
  }
  return evaluateScopeDeviation({
    changedFiles: changedPaths(pr),
    outOfScopeFiles: inv.outOfScopeFiles,
    affectedModules: inv.affectedModules,
    dependencies: inv.dependencies,
  });
}
