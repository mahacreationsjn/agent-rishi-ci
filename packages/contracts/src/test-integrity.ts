import { z } from "zod";

export const TestIntegrityFindingKind = z.enum([
  "skip_added",
  "only_added",
  "todo_added",
  "assertions_removed",
  "timeout_relaxed",
  "patch_missing",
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

const SKIP_RE =
  /\b(?:it|test|describe)\.skip\s*\(|\b(?:xit|xtest|xdescribe)\s*\(|@pytest\.mark\.skip|#\[ignore\]/g;
const ONLY_RE = /\b(?:it|test|describe)\.only\s*\(|\b(?:fit|fdescribe)\s*\(/g;
const TODO_RE = /\b(?:it|test|describe)\.todo\s*\(/g;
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

function analyzeFilePatch(file: string, patch: string): TestIntegrityFinding[] {
  const findings: TestIntegrityFinding[] = [];
  const lines = patch.split(/\r?\n/);
  // Only the header, before the first hunk, says a file was deleted or names the files; in a
  // hunk, `+++ ` and `--- ` are an added `++ ` line and a removed `-- ` line.
  const firstHunk = lines.findIndex((line) => line.startsWith("@@") || !HEADER_LINE.test(line));
  const header = firstHunk < 0 ? lines : lines.slice(0, firstHunk);
  // Deleting a whole test file removes all its lines cleanly and is handled by `tests` check.
  if (header.includes("+++ /dev/null")) return findings;

  let addedSkip = 0;
  let removedSkip = 0;
  let addedOnly = 0;
  let removedOnly = 0;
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
      addedOnly += countMatches(code, ONLY_RE);
      addedTodo += countMatches(code, TODO_RE);
      addedAssert += countMatches(code, ASSERT_RE);
      maxAddedTimeout = Math.max(maxAddedTimeout, maxTimeoutMs(code));
    } else if (line.startsWith("-")) {
      const code = line.slice(1);
      removedSkip += countMatches(code, SKIP_RE);
      removedOnly += countMatches(code, ONLY_RE);
      removedTodo += countMatches(code, TODO_RE);
      removedAssert += countMatches(code, ASSERT_RE);
      maxRemovedTimeout = Math.max(maxRemovedTimeout, maxTimeoutMs(code));
    }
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
  return findings;
}

/** Inspects unified patches of changed test files for tampering signals (skip/only/removed asserts). */
export function analyzeTestIntegrity(files: readonly TestPatchInput[]): TestIntegrityReport {
  const findings: TestIntegrityFinding[] = [];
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
    findings.push(...analyzeFilePatch(file.path, file.patch));
  }
  return {
    clean: findings.length === 0,
    findings,
    summary:
      findings.length > 0
        ? `Test integrity violation: ${findings.map((f) => f.detail).join("; ")}`
        : "Test patches pass integrity checks.",
  };
}
