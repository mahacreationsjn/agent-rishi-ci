/**
 * Classify `git fetch` errors so a damaged repository is never mistaken for being offline.
 * - `damaged`: broken/empty refs, bad or missing objects, corrupt index/packfiles. New work in
 *   that project must stop instead of silently starting from an old local base.
 * - `offline`: network, DNS, unreachable/missing remote, auth or timeout. Safe to carry on with
 *   the local branch and note it on the session.
 */

export type FetchFailureKind = "offline" | "damaged";

/** Patterns emitted by git when the local repository or its refs/objects are damaged. */
const DAMAGED_PATTERNS: readonly RegExp[] = [
  /\bbad object\b/i,
  /\bdid not send all necessary objects\b/i,
  /\bobject file .+ is (?:empty|corrupt)\b/i,
  /\b(?:loose object|packfile|index file)\b.*\bcorrupt/i,
  /\bcorrupt(?:ed|ion)?\b/i,
  /\binvalid sha1 pointer\b/i,
  /\bbadRefContent\b/i,
  /\b(?:broken|bad) ref\b/i,
  /\bref .+ is broken\b/i,
  /\bfailed to read .+ object\b/i,
  /\bdoes not point to a valid object\b/i,
  /\bmissing (?:blob|tree|commit|tag|object)\b/i,
  /\bnot a valid object\b/i,
  /\bbad (?:tree|commit|tag)\b/i,
  /\bpack has bad object\b/i,
  /\binflate returned\b/i,
  /\bunknown index entry format\b/i,
  /\bheader mismatch\b/i,
  /\bhash mismatch\b/i,
];

/** Extract text from an unknown error. */
export function fetchErrorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Classify a failed `git fetch` message as `damaged` or `offline`. */
export function classifyFetchError(message: string): FetchFailureKind {
  for (const pattern of DAMAGED_PATTERNS) {
    if (pattern.test(message)) return "damaged";
  }
  return "offline";
}

/** True when a thrown fetch error points to repository damage rather than connectivity. */
export function isDamagedFetchError(error: unknown): boolean {
  return classifyFetchError(fetchErrorText(error)) === "damaged";
}
