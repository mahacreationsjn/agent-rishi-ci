import { analyzePrDiffQuality, type StaticQualityReport } from "@agent-rishi/contracts";
import type { FactoryPr } from "./github-port";

/** Runs deterministic pre-review static code quality checks over changed code patches in `pr`. */
export function evaluatePrStaticQuality(
  pr: Pick<FactoryPr, "qualityPatches">,
): StaticQualityReport {
  return analyzePrDiffQuality(pr.qualityPatches ?? []);
}

/** Returns `<static_quality_report>...</static_quality_report>` for `reviewerPrompt`, or `""` if clean. */
export function formatStaticQualitySection(pr: Pick<FactoryPr, "qualityPatches">): string {
  return evaluatePrStaticQuality(pr).promptBlock;
}
