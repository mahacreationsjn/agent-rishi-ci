import {
  analyzePrDiffQuality,
  type HygieneFinding,
  type HygieneSweepReport,
  type QualityPatchInput,
} from "@agent-rishi/contracts";

/**
 * Deterministic read-only hygiene sweep helper (Phase M6).
 * Scans recent code patches and module sizes for TODO/suppression drift, duplicate helpers, and
 * oversized modules, returning findings for human/factory approval (never auto-mutating code).
 */

const MODULE_BLOAT_WARNING_LINES = 380;

export interface HygieneAuditFileInput extends QualityPatchInput {
  totalLines?: number;
}

export function runHygieneAudit(files: readonly HygieneAuditFileInput[]): HygieneSweepReport {
  const quality = analyzePrDiffQuality(files);
  const findings: HygieneFinding[] = quality.findings.map((f) => ({
    file: f.file,
    kind:
      f.kind === "todo_or_ignore_drift"
        ? "todo_drift"
        : f.kind === "duplicate_block"
          ? "duplicate_helper"
          : "oversized_module",
    severity: f.kind === "large_module_bloat" ? "high" : "medium",
    detail: f.detail,
  }));

  const seenSizeFiles = new Set(
    findings.filter((f) => f.kind === "oversized_module").map((f) => f.file),
  );
  for (const file of files) {
    if (
      typeof file.totalLines === "number" &&
      file.totalLines >= MODULE_BLOAT_WARNING_LINES &&
      !seenSizeFiles.has(file.path)
    ) {
      findings.push({
        file: file.path,
        kind: "oversized_module",
        severity: file.totalLines > 400 ? "high" : "medium",
        detail: `Module \`${file.path}\` has ${file.totalLines} lines (approaching/exceeding 400-line Constitution limit)`,
      });
    }
  }

  return {
    scannedFiles: files.length,
    findings,
    readOnlyAudit: true,
    requiresOwnerOrFactoryApproval: true,
    summary:
      findings.length === 0
        ? `Hygiene sweep scanned ${files.length} file(s) with zero issues.`
        : `Hygiene sweep found ${findings.length} audit item(s) across ${files.length} file(s); owner/factory approval required before refactoring.`,
  };
}
