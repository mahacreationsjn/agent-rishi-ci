import { OUTPUT_PREVIEW_CHARS } from "@agent-rishi/contracts";

/** Maximum characters kept from the output of a tool that sets `trimOutput` (`16,000`). */
export const MAX_TOOL_OUTPUT_CHARS = OUTPUT_PREVIEW_CHARS;

const ERROR_LINE_RE =
  /(?:\b(?:error|failed|exception|fatal|traceback|enoent|eperm|timeout|timed out)\b|^(?:FAIL|ERR!)\s)/i;

function looksLikeValidJson(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Collapses consecutive duplicate non-empty lines when repeated at least `minRepeat` times.
 * Pure and deterministic.
 */
export function collapseDuplicateLines(text: string, minRepeat = 4): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const current = lines[i] ?? "";
    let run = 1;
    while (i + run < lines.length && lines[i + run] === current) {
      run++;
    }
    if (current.trim() !== "" && run >= minRepeat) {
      out.push(current, `[... repeated line omitted ${run - 1} more times]`);
    } else {
      for (let k = 0; k < run; k++) out.push(lines[i + k] ?? "");
    }
    i += run;
  }
  return out.join("\n");
}

function sliceSafeStart(text: string, max: number): string {
  if (max <= 0) return "";
  let cut = Math.min(text.length, max);
  const lastNl = text.lastIndexOf("\n", cut);
  if (lastNl > Math.floor(max * 0.5)) cut = lastNl;
  if (cut > 0 && cut < text.length) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return text.slice(0, cut);
}

function sliceSafeEnd(text: string, max: number): string {
  if (max <= 0) return "";
  let start = Math.max(0, text.length - max);
  const nextNl = text.indexOf("\n", start);
  if (nextNl !== -1 && nextNl < start + Math.floor(max * 0.35)) start = nextNl + 1;
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  }
  return text.slice(start);
}

function extractMiddleErrorLines(
  text: string,
  headLen: number,
  tailLen: number,
  budget: number,
): string {
  if (budget <= 0 || headLen + tailLen >= text.length) return "";
  const middle = text.slice(headLen, text.length - tailLen);
  const picked: string[] = [];
  let used = 0;
  for (const line of middle.split(/\r?\n/)) {
    if (!ERROR_LINE_RE.test(line)) continue;
    const clipped = line.length > 300 ? `${line.slice(0, 297)}...` : line;
    if (used + clipped.length + 1 > budget) break;
    picked.push(clipped);
    used += clipped.length + 1;
  }
  return picked.join("\n");
}

/**
 * Enforces deterministic MCP tool output hygiene:
 * - Preserves valid JSON verbatim, whatever its length: cut JSON can't be read.
 * - Collapses long runs of repeated non-empty lines (`>= 8` below cap, `>= 3` above cap).
 * - Above `maxChars`, retains head + middle error lines + tail cleanly within `maxChars`.
 */
export function sanitizeToolOutput(text: string, maxChars = MAX_TOOL_OUTPUT_CHARS): string {
  if (maxChars <= 0) return "";
  if (looksLikeValidJson(text)) return text;
  if (text.length <= maxChars) {
    return collapseDuplicateLines(text, 8);
  }

  const deduped = collapseDuplicateLines(text, 3);
  if (deduped.length <= maxChars) {
    const note = `\n[output hygiene: collapsed repeated lines; original ${text.length} chars]`;
    if (deduped.length + note.length <= maxChars) return `${deduped}${note}`;
    return deduped;
  }

  const headBudget = Math.floor(maxChars * 0.25);
  const tailBudget = Math.floor(maxChars * 0.45);
  const errorBudget = Math.max(0, Math.floor(maxChars * 0.2));

  const head = sliceSafeStart(deduped, headBudget);
  const tail = sliceSafeEnd(deduped, tailBudget);
  const errors = extractMiddleErrorLines(deduped, head.length, tail.length, errorBudget);
  const omitted = Math.max(0, text.length - head.length - tail.length);
  const marker = `\n... [truncated ${omitted} of ${text.length} chars; keeping head${errors ? ", error lines," : ""} and tail] ...\n`;
  const errorSection = errors ? `${marker}[key error lines]\n${errors}\n...\n` : marker;

  const combined = `${head}${errorSection}${tail}`;
  if (combined.length <= maxChars) return combined;

  // Hard cap guarantee if errorSection + marker squeezed head/tail slightly.
  const overflow = combined.length - maxChars;
  const trimmedHead = sliceSafeStart(head, Math.max(0, head.length - overflow));
  const fallback = `${trimmedHead}${errorSection}${tail}`;
  return fallback.length <= maxChars ? fallback : sliceSafeEnd(fallback, maxChars);
}
