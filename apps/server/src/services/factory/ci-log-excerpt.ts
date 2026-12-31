import { redactAndCount } from "@agent-rishi/contracts";

/**
 * Extract bounded, secret-redacted failure excerpts from CI job logs.
 * Keeps the long window on the first error block (assertion/error line, diff, and stack line)
 * rather than an earlier progress-list line, drops trailing runner cleanup output, and omits
 * `##[error]` annotations that repeat an error line already included in the excerpt.
 */

/** Maximum lines included from a failing CI job log in a revise request. */
export const CI_LOG_MAX_LINES = 60;

/** Strip ANSI escape codes and GitHub Actions timestamp prefixes from a log line. */
function cleanLogLine(line: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escape sequences from CI logs
  const noAnsi = line.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
  return noAnsi.replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s?/, "").trimEnd();
}

const FAILURE_LINE =
  /(?:^|\s)(?:FAIL\b|FAILED\b|×\s|✗\s|✕\s|##\[error\]|AssertionError\b|TypeError\b|ReferenceError\b|SyntaxError\b|Error:|error TS\d+:|--- FAIL:|Process completed with exit code [1-9]\d*|FAILED\s+\S+::)/;

const PROGRESS_LINE = /^\s*[×✗✕]\s+/;
const ERROR_ANNOTATION = /^\s*##\[error\]\s*/;
const ERROR_DETAIL_LINE =
  /(?:^|\s)(?:AssertionError\b|TypeError\b|ReferenceError\b|SyntaxError\b|Error:|error TS\d+:)/;

const TEST_NAME_PATTERNS: readonly RegExp[] = [
  /^\s*[×✗✕]\s+(.+?)(?:\s+\d+(?:\.\d+)?\s*m?s)?\s*$/,
  /^\s*---\s+FAIL:\s+(\S+)/,
  /^\s*FAILED\s+(\S+::\S+)/,
  /^\s*test\s+(\S+)\s+\.\.\.\s+FAILED\s*$/,
  /^\s*●\s+(.+)$/,
];

const ERROR_LINE_PATTERN =
  /(?:##\[error\]\s*(.+)|(AssertionError|TypeError|ReferenceError|SyntaxError|Error):\s*(.+)|error TS\d+:\s*(.+)|Process completed with exit code [1-9]\d*)/;

const STACK_LINE = /^\s*(?:❯\s+\S+|at\s+(?:\S+\s+\()?\S+:\d+:\d+\)?|File ".*", line \d+)/;
const CLEANUP_START =
  /^(?:Post job cleanup\.|##\[group\]Post\s|Cleaning up orphan processes|Evaluate and set job outputs|Complete job)/i;
const SUMMARY_LINE =
  /^\s*(?:Test Files\s+\d+|Tests\s+\d+|FAIL\s+\d+\s+tests?|Passed:\s+\d+|Failed:\s+\d+)/;
const FIRST_FAILURE_MAX_AFTER = 30;
const FIRST_FAILURE_FALLBACK_AFTER = 20;
const OTHER_FAILURE_MAX_AFTER = 12;

/** Redact secrets from CI log text using Agent Rishi's shared redactor (and optional Vault values). */
export function redactCiText(text: string, known: readonly string[] = []): string {
  return redactAndCount(text, { known }).text;
}

export interface ExtractedFailure {
  failingTests: string[];
  error: string | null;
  excerpt: string;
  truncated: boolean;
}

function normalizeErrorText(line: string): string {
  return line.replace(ERROR_ANNOTATION, "").trim().replace(/\s+/g, " ");
}

/** Whether there is any line strictly between `from` and `to` not in `skipped`. */
function hasUnskippedGap(from: number, to: number, skipped: Set<number>): boolean {
  for (let idx = from + 1; idx < to; idx++) {
    if (!skipped.has(idx)) return true;
  }
  return false;
}

/** Drop the runner's post-job cleanup lines after the last `##[error]` (or trailing cleanup). */
function dropRunnerCleanup(lines: string[]): { lines: string[]; dropped: boolean } {
  let lastError = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if ((lines[i] ?? "").includes("##[error]")) {
      lastError = i;
      break;
    }
  }
  const searchFrom = lastError >= 0 ? lastError + 1 : 0;
  for (let i = searchFrom; i < lines.length; i++) {
    if (CLEANUP_START.test((lines[i] ?? "").trim())) {
      return { lines: lines.slice(0, i), dropped: true };
    }
  }
  return { lines, dropped: false };
}

/** Find the end index for a failure hit: extend through its stack line (bounded). */
function failureWindowEnd(
  lines: string[],
  hit: number,
  maxAfter: number,
  fallback: number,
): number {
  const limit = Math.min(lines.length - 1, hit + maxAfter);
  for (let i = hit + 1; i <= limit; i++) {
    if (STACK_LINE.test(lines[i] ?? "")) return i;
  }
  return Math.min(lines.length - 1, hit + fallback);
}

/**
 * Select the line indices to keep, giving the long window to the first error-detail block
 * (or first non-progress hit when no error-detail line exists). Progress-list lines (`×`, `✗`, `✕`)
 * are only used for windowing when no other failure hits exist.
 */
function selectExcerptIndices(
  trimmedLines: string[],
  hitIndices: number[],
  errorHits: number[],
  nonProgressHits: number[],
  maxLines: number,
): number[] {
  if (trimmedLines.length <= maxLines) {
    return trimmedLines.map((_, idx) => idx);
  }
  if (hitIndices.length === 0) {
    const start = Math.max(0, trimmedLines.length - maxLines);
    return Array.from({ length: trimmedLines.length - start }, (_, i) => start + i);
  }

  const keep = new Set<number>();
  const shownText = new Set<string>();
  const isDupAnnotation = (idx: number): boolean => {
    const line = trimmedLines[idx] ?? "";
    if (!ERROR_ANNOTATION.test(line)) return false;
    const norm = normalizeErrorText(line);
    return norm.length > 0 && shownText.has(norm);
  };
  const addRange = (from: number, to: number) => {
    const lo = Math.max(0, from);
    const hi = Math.min(trimmedLines.length - 1, to);
    for (let idx = lo; idx <= hi && keep.size < maxLines; idx++) {
      if (isDupAnnotation(idx)) continue;
      keep.add(idx);
      const norm = normalizeErrorText(trimmedLines[idx] ?? "");
      if (norm) shownText.add(norm);
    }
  };

  const orderedHits =
    errorHits.length > 0
      ? [
          ...errorHits,
          ...nonProgressHits.filter(
            (i) => !errorHits.includes(i) && !ERROR_ANNOTATION.test(trimmedLines[i] ?? ""),
          ),
          ...nonProgressHits.filter((i) => ERROR_ANNOTATION.test(trimmedLines[i] ?? "")),
        ]
      : nonProgressHits.length > 0
        ? nonProgressHits
        : hitIndices;

  const first = orderedHits[0] as number;
  addRange(
    first - 2,
    failureWindowEnd(trimmedLines, first, FIRST_FAILURE_MAX_AFTER, FIRST_FAILURE_FALLBACK_AFTER),
  );
  for (let h = 1; h < orderedHits.length && keep.size < maxLines; h++) {
    const hit = orderedHits[h] as number;
    if (keep.has(hit) || isDupAnnotation(hit)) continue;
    addRange(hit - 1, failureWindowEnd(trimmedLines, hit, OTHER_FAILURE_MAX_AFTER, 8));
  }
  // Keep concise test summary lines (before cleanup) if room remains.
  for (let i = Math.max(0, trimmedLines.length - 12); i < trimmedLines.length; i++) {
    if (keep.size >= maxLines) break;
    if (SUMMARY_LINE.test(trimmedLines[i] ?? "")) keep.add(i);
  }
  return [...keep].sort((a, b) => a - b).slice(0, maxLines);
}

/** Render selected indices with ellipsis separators while dropping duplicate `##[error]` lines. */
function renderSelectedLines(trimmedLines: string[], selected: number[]): string[] {
  const shownNonAnnotations = new Set<string>();
  for (const idx of selected) {
    const line = trimmedLines[idx] ?? "";
    if (ERROR_ANNOTATION.test(line)) continue;
    const norm = normalizeErrorText(line);
    if (norm) shownNonAnnotations.add(norm);
  }
  const seenAnnotations = new Set<string>();
  const skippedDuplicates = new Set<number>();
  for (const idx of selected) {
    const line = trimmedLines[idx] ?? "";
    if (!ERROR_ANNOTATION.test(line)) continue;
    const norm = normalizeErrorText(line);
    if (!norm) continue;
    if (shownNonAnnotations.has(norm) || seenAnnotations.has(norm)) {
      skippedDuplicates.add(idx);
    } else {
      seenAnnotations.add(norm);
    }
  }
  const lines: string[] = [];
  let prevIdx: number | null = null;
  for (const idx of selected) {
    if (skippedDuplicates.has(idx)) continue;
    if (prevIdx !== null && hasUnskippedGap(prevIdx, idx, skippedDuplicates)) lines.push("...");
    lines.push(trimmedLines[idx] ?? "");
    prevIdx = idx;
  }
  return lines;
}

/**
 * Extract up to `maxLines` lines around the failure from a CI job log, identifying failing tests
 * and the primary error line, dropping post-job cleanup lines, extending the first error block
 * through its stack line (ignoring earlier progress-list lines for windowing), omitting duplicate
 * `##[error]` annotations, and redacting all secrets.
 */
export function extractFailureExcerpt(
  rawLog: string,
  opts: { maxLines?: number; known?: readonly string[] } = {},
): ExtractedFailure {
  const maxLines = opts.maxLines ?? CI_LOG_MAX_LINES;
  const known = opts.known ?? [];
  const rawLines = rawLog.split(/\r?\n/).map(cleanLogLine);
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const { lines: trimmedLines, dropped } = dropRunnerCleanup(rawLines);
  while (trimmedLines.length > 0 && trimmedLines[trimmedLines.length - 1] === "") {
    trimmedLines.pop();
  }

  const failingTests: string[] = [];
  const seenTests = new Set<string>();
  const hitIndices: number[] = [];
  const errorHits: number[] = [];
  const nonProgressHits: number[] = [];
  let error: string | null = null;

  for (let i = 0; i < trimmedLines.length; i++) {
    const line = trimmedLines[i] ?? "";
    if (!FAILURE_LINE.test(line)) continue;
    hitIndices.push(i);
    if (!ERROR_ANNOTATION.test(line) && ERROR_DETAIL_LINE.test(line)) errorHits.push(i);
    if (!PROGRESS_LINE.test(line)) nonProgressHits.push(i);
    for (const pattern of TEST_NAME_PATTERNS) {
      const m = pattern.exec(line);
      const rawName = m?.[1]?.trim();
      if (!rawName) continue;
      const name = redactCiText(rawName, known).slice(0, 160);
      if (!seenTests.has(name)) {
        seenTests.add(name);
        failingTests.push(name);
      }
      break;
    }
    if (!error) {
      const em = ERROR_LINE_PATTERN.exec(line);
      if (em) error = redactCiText((em[0] ?? line).trim(), known).slice(0, 240);
    }
  }

  const selected = selectExcerptIndices(
    trimmedLines,
    hitIndices,
    errorHits,
    nonProgressHits,
    maxLines,
  );
  const lines = renderSelectedLines(trimmedLines, selected);
  const finalLines = lines.length > maxLines ? lines.slice(0, maxLines) : lines;
  const excerpt = redactCiText(finalLines.join("\n"), known);
  return {
    failingTests: failingTests.slice(0, 10),
    error,
    excerpt,
    truncated: dropped || trimmedLines.length > selected.length,
  };
}
