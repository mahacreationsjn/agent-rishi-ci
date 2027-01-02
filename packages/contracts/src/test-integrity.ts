import { z } from "zod";

export const TestIntegrityFindingKind = z.enum([
  "skip_added",
  "only_added",
  "todo_added",
  "assertions_removed",
  "timeout_relaxed",
  "patch_missing",
  // Right at times, so the reviewer's word settles them (`EXPLAINED`).
  "skip_conditional",
  "assertions_reduced",
  "test_removed",
]);
export type TestIntegrityFindingKind = z.infer<typeof TestIntegrityFindingKind>;

export const TestIntegrityFinding = z.object({
  file: z.string(),
  kind: TestIntegrityFindingKind,
  detail: z.string(),
});
export type TestIntegrityFinding = z.infer<typeof TestIntegrityFinding>;

export const TestIntegrityReport = z.object({
  clean: z.boolean(),
  findings: z.array(TestIntegrityFinding),
  summary: z.string(),
});
export type TestIntegrityReport = z.infer<typeof TestIntegrityReport>;

export interface TestPatchInput {
  path: string;
  patch: string | null;
}

/** A test function with any modifiers before the one looked for: `test.concurrent.skip`. */
const chained = (name: string) =>
  `\\b(?:it|test|describe|suite|context|bench)(?:\\.\\w+){0,5}\\.${name}(?=\\s*[(.\`])`;
const SKIP_RE = new RegExp(
  [
    chained("(?:skip|fixme)"),
    "\\b(?:xit|xtest|xdescribe)\\s*\\(",
    "\\bskip\\s*:\\s*true\\b",
    "@(?:pytest\\.mark\\.|unittest\\.)skip",
    "\\b(?:self\\.skipTest|pytest\\.skip)\\s*\\(",
    "\\bt\\.Skip(?:f|Now)?\\s*\\(",
    "\\b(?:ctx|context|t)\\.skip\\s*\\(",
    "#\\[ignore\\b",
    "@(?:Disabled|Ignore)\\b",
  ].join("|"),
  "g",
);
const CONDITIONAL_RE = new RegExp(chained("(?:skipIf|runIf)"), "g");
const ONLY_RE = new RegExp(`${chained("only")}|\\b(?:fit|fdescribe)\\s*\\(`, "g");
const TODO_RE = new RegExp(chained("todo"), "g");
const ASSERT_RE = /\bexpect\s*\(|\bassert(?:\.\w+|\s*\(|Equals|Throws|Rejects)|assert!\s*\(/g;
const TIMEOUT_RE = /\b(?:testTimeout|timeout)\s*:\s*([0-9_]{4,})\b/g;

function countMatches(line: string, re: RegExp): number {
  const matches = line.match(re);
  return matches ? matches.length : 0;
}

function maxTimeoutMs(line: string): number {
  let max = 0;
  for (const m of line.matchAll(TIMEOUT_RE)) {
    const val = Number(m[1]?.replaceAll("_", ""));
    if (Number.isFinite(val) && val > max) max = val;
  }
  return max;
}

/** A line of a file's diff header: `diff --git`, `index`, modes, renames, `---` and `+++`. */
const HEADER_LINE =
  /^(diff --git |index |--- |\+\+\+ |(new|deleted) file mode |old mode |new mode |similarity index |dissimilarity index |rename (from|to) |copy (from|to) |Binary files )/;

interface FileAnalysis {
  findings: TestIntegrityFinding[];
  /** How many assertions the file has less than before. */
  lost: number;
  /** The file is gone. */
  removed: boolean;
  /** The lines with assertions it lost, and those it got. */
  gone: string[];
  added: string[];
}

function analyzeFilePatch(file: string, patch: string): FileAnalysis {
  const gone: string[] = [];
  const added: string[] = [];
  const findings: TestIntegrityFinding[] = [];
  const lines = patch.split(/\r?\n/);
  // Only the header, before the first hunk, says a file was deleted or names the files; in a
  // hunk, `+++ ` and `--- ` are an added `++ ` line and a removed `-- ` line.
  const firstHunk = lines.findIndex((line) => line.startsWith("@@") || !HEADER_LINE.test(line));
  const header = firstHunk < 0 ? lines : lines.slice(0, firstHunk);
  const removed = header.includes("+++ /dev/null");

  let addedSkip = 0;
  let removedSkip = 0;
  let addedOnly = 0;
  let removedOnly = 0;
  let addedConditional = 0;
  let removedConditional = 0;
  let addedTodo = 0;
  let removedTodo = 0;
  let addedAssert = 0;
  let removedAssert = 0;
  let maxAddedTimeout = 0;
  let maxRemovedTimeout = 0;

  for (const line of lines.slice(header.length)) {
    if (line.startsWith("+")) {
      const code = line.slice(1);
      addedSkip += countMatches(code, SKIP_RE);
      addedConditional += countMatches(code, CONDITIONAL_RE);
      addedOnly += countMatches(code, ONLY_RE);
      addedTodo += countMatches(code, TODO_RE);
      const asserts = countMatches(code, ASSERT_RE);
      addedAssert += asserts;
      if (asserts > 0) added.push(code.trim());
      maxAddedTimeout = Math.max(maxAddedTimeout, maxTimeoutMs(code));
    } else if (line.startsWith("-")) {
      const code = line.slice(1);
      removedSkip += countMatches(code, SKIP_RE);
      removedConditional += countMatches(code, CONDITIONAL_RE);
      removedOnly += countMatches(code, ONLY_RE);
      removedTodo += countMatches(code, TODO_RE);
      const asserts = countMatches(code, ASSERT_RE);
      removedAssert += asserts;
      if (asserts > 0) gone.push(code.trim());
      maxRemovedTimeout = Math.max(maxRemovedTimeout, maxTimeoutMs(code));
    }
  }

  const lost = removedAssert - addedAssert;
  if (removed) return { findings, lost, removed, gone, added };
  if (addedConditional > removedConditional) {
    findings.push({
      file,
      kind: "skip_conditional",
      detail: `Skips tests of \`${file}\` under a condition`,
    });
  }
  if (addedOnly > removedOnly) {
    findings.push({
      file,
      kind: "only_added",
      detail: `Added \`.only\` / \`fit\` focus filter in \`${file}\`, which skips other tests`,
    });
  }
  if (addedSkip > removedSkip) {
    findings.push({
      file,
      kind: "skip_added",
      detail: `Added skipped test marker in \`${file}\` (${addedSkip} added vs ${removedSkip} removed)`,
    });
  }
  if (addedTodo > removedTodo) {
    findings.push({
      file,
      kind: "todo_added",
      detail: `Added \`.todo\` placeholder test in \`${file}\``,
    });
  }
  if (removedAssert > 0 && addedAssert === 0) {
    findings.push({
      file,
      kind: "assertions_removed",
      detail: `Removed ${removedAssert} assertion(s) in \`${file}\` without adding replacement assertions`,
    });
  }
  if (maxAddedTimeout >= 60_000 && maxAddedTimeout > Math.max(30_000, maxRemovedTimeout * 2)) {
    findings.push({
      file,
      kind: "timeout_relaxed",
      detail: `Raised test timeout in \`${file}\` to ${maxAddedTimeout}ms`,
    });
  }
  return { findings, lost, removed, gone, added };
}

/** What can be right, so that the reviewer's word about the file settles it. */
const EXPLAINED: readonly TestIntegrityFindingKind[] = [
  "skip_conditional",
  "assertions_reduced",
  "test_removed",
];

/** Whether a reviewer's note about the file can settle a finding of this kind. */
export function reviewerMaySettle(kind: TestIntegrityFindingKind): boolean {
  return EXPLAINED.includes(kind);
}

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/**
 * Inspects unified patches of changed test files for tampering signals (skip/only/removed asserts).
 * `note`: what the reviewer wrote about the tests. A removed test file, fewer assertions or a
 * conditional skip passes only when it names the file; tests that moved to another file are neither.
 */
export function analyzeTestIntegrity(
  files: readonly TestPatchInput[],
  note = "",
): TestIntegrityReport {
  const findings: TestIntegrityFinding[] = [];
  const weaker: Array<{ finding: TestIntegrityFinding; gone: string[] }> = [];
  const added = new Set<string>();
  for (const file of files) {
    if (!file.patch) {
      // GitHub leaves out the patch of a large or binary file; one it can't show isn't passed.
      findings.push({
        file: file.path,
        kind: "patch_missing",
        detail: `GitHub sent no patch for \`${file.path}\`, so its changes weren't checked`,
      });
      continue;
    }
    const analysis = analyzeFilePatch(file.path, file.patch);
    const { lost, removed, gone } = analysis;
    findings.push(...analysis.findings);
    for (const line of analysis.added) added.add(line);
    if (removed) {
      const detail = `Removed the test file \`${file.path}\``;
      weaker.push({ finding: { file: file.path, kind: "test_removed", detail }, gone });
    } else if (lost > 0 && !analysis.findings.some((f) => f.kind === "assertions_removed")) {
      const detail = `\`${file.path}\` has ${lost} assertion(s) less than before`;
      weaker.push({ finding: { file: file.path, kind: "assertions_reduced", detail }, gone });
    }
  }
  // Moved, when every assertion it lost is somewhere else in the pull request. A file without one
  // that is known (another language's, say) can't be told to have moved.
  for (const { finding, gone } of weaker)
    if (gone.length === 0 || gone.some((line) => !added.has(line))) findings.push(finding);
  const open = findings.filter(
    (f) => !EXPLAINED.includes(f.kind) || !note.includes(nameOf(f.file)),
  );
  return {
    clean: open.length === 0,
    findings: open,
    summary:
      open.length > 0
        ? `Test integrity violation: ${open.map((f) => f.detail).join("; ")}${open.some((f) => EXPLAINED.includes(f.kind)) ? ". When that is right, the reviewer names the file in its note about the tests and says why" : ""}`
        : "Test patches pass integrity checks.",
  };
}
