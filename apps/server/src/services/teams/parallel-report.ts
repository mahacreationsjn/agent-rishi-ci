import {
  type ParallelSlotState,
  type RoleTemplateFile,
  TeamReportValue,
} from "@agent-rishi/contracts";
import { z } from "zod";
import { shapeProblem } from "./step-failures";
import {
  CitationError,
  type CitationLook,
  checkCitations,
  citationText,
  unmarked,
} from "./team-evidence";
import { reportFields } from "./team-state";

type ReportValue = z.infer<typeof TeamReportValue>;

/** The fields of the report that joins the validators' (`driveParallelValidation`). */
export const JOINED_FIELDS = [
  "consensus",
  "confidence",
  "confidenceSpread",
  "evidence",
  "assumptions",
  "disagreements",
  "validators",
  "providers",
  "summary",
] as const;

/** The parts of a validator's report. */

export function splitItems(raw: ReportValue | undefined): string[] {
  if (Array.isArray(raw)) return raw.map(citationText);
  if (typeof raw !== "string") return [];
  return raw
    .split(/\n|;/)
    .map((s) => s.replace(/^[-*\d.)\s]+/, "").trim())
    .filter(Boolean);
}

export function numConfidence(raw: unknown): number {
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

/** A validator's report when it is what its role declares, else what is wrong with it. */
export function validReport(
  role: RoleTemplateFile,
  value: unknown,
  look?: CitationLook,
): { report: ParallelSlotState["report"] } | { problem: string; answer: unknown } {
  const given = reportFields(role).safeParse(unmarked(role, value));
  if (!given.success) return { problem: shapeProblem(given.error, value), answer: value };
  try {
    const fields = checkCitations(role, given.data, look);
    return { report: z.record(z.string(), TeamReportValue).parse(fields) };
  } catch (error) {
    if (error instanceof CitationError) return { problem: error.message, answer: value };
    throw error;
  }
}

/** As many of the entries as a report field holds, and how many were left out. */
export function jsonList(entries: readonly unknown[]): string {
  const max = 60_000;
  let kept = entries.length;
  let size = 2;
  for (const [i, entry] of entries.entries()) {
    size += JSON.stringify(entry).length + 1;
    if (size <= max) continue;
    kept = i;
    break;
  }
  const left = entries.length - kept;
  return JSON.stringify([...entries.slice(0, kept), ...(left ? [`${left} more left out`] : [])]);
}
