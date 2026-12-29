import { z } from "zod";
import { compileGlob, globMatches } from "./glob";

/**
 * Structured scope metadata carried on a factory analysis report (`FactoryAnalysisReport`) and
 * persisted on the resulting `Investigation`. Every field is optional so minimal specs keep
 * parsing while structured specs can explicitly declare what they touch and what stays untouched.
 */
export const SpecScopeFields = z.object({
  affectedModules: z
    .array(z.string().trim().min(1).max(200))
    .max(20)
    .optional()
    .describe("Repo modules, packages, or directories this change will modify"),
  dependencies: z
    .array(z.string().trim().min(1).max(200))
    .max(20)
    .optional()
    .describe("Package or service dependencies added/updated; pass [] if none should change"),
  regressionRisks: z
    .array(z.string().trim().min(1).max(300))
    .max(12)
    .optional()
    .describe("Workflows, invariants, or edge cases that could regress from this change"),
  outOfScopeFiles: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(250)
        .refine((p) => compileGlob(p) !== null, "Too many alternatives: name fewer per pattern"),
    )
    .max(30)
    .optional()
    .describe(
      "Repo-relative paths, directories, or globs that must not be modified by this PR; not the changelog, which CI may want a line in",
    ),
});
export type SpecScopeFields = z.infer<typeof SpecScopeFields>;

export const ScopeDeviationReport = z.object({
  outOfScopeHits: z.array(z.string()),
  dependencyManifestHits: z.array(z.string()),
  hasDeviation: z.boolean(),
  summary: z.string(),
});
export type ScopeDeviationReport = z.infer<typeof ScopeDeviationReport>;

export interface EvaluateScopeDeviationInput {
  changedFiles: readonly string[];
  outOfScopeFiles?: readonly string[] | null;
  affectedModules?: readonly string[] | null;
  dependencies?: readonly string[] | null;
}

const DEPENDENCY_MANIFEST_NAMES = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lockb",
  "cargo.toml",
  "cargo.lock",
  "pyproject.toml",
  "requirements.txt",
  "npm-shrinkwrap.json",
  "bun.lock",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  "pnpm-workspace.yaml",
  "deno.json",
  "deno.lock",
  "poetry.lock",
  "pipfile",
  "pipfile.lock",
  "uv.lock",
  "setup.py",
  "setup.cfg",
  "go.mod",
  "go.sum",
  "gemfile",
  "gemfile.lock",
  "composer.json",
  "composer.lock",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "gradle.lockfile",
  "packages.lock.json",
  "directory.packages.props",
  "mix.exs",
  "mix.lock",
  "pubspec.yaml",
  "pubspec.lock",
  "package.swift",
  "package.resolved",
]);

/** Normalizes repo-relative POSIX paths for comparison. */
export function normalizeScopePath(raw: string): string {
  return raw
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

/**
 * Matches a normalized repo-relative file path against a normalized scope pattern (`glob.ts`).
 * Plain directory names (e.g. `apps/desktop` or `apps/desktop/`) match exact files or anything
 * beneath them. A pattern that can't be read (too many alternatives) is no match.
 */
export function matchesScopePattern(filePath: string, rawPattern: string): boolean {
  const file = normalizeScopePath(filePath);
  const pattern = normalizeScopePath(rawPattern);
  if (!file || !pattern) return false;
  return globMatches(file, compileGlob(pattern)) === true;
}

/**
 * Whether a file must stay untouched: like `matchesScopePattern`, but in any case, as Windows and
 * macOS see paths, and a pattern that can't be read covers every file.
 */
function isOutOfScope(file: string, pattern: string): boolean {
  return globMatches(file.toLowerCase(), compileGlob(pattern.toLowerCase())) !== false;
}

/**
 * The changelog, which many projects' CI wants a line in: a spec that listed it as untouched
 * guessed, and the line the project asks for is no reason to stop for a person.
 */
const CHANGELOG =
  /(?:^|\/)(?:(?:changelog|changes|history|news)(?:\.(?:md|mdx|txt|rst))?|\.?change(?:s|sets?)\/[^/]+\.md)$/i;

function isDependencyManifest(normalizedPath: string): boolean {
  const base = normalizedPath.split("/").pop()?.toLowerCase() ?? "";
  return DEPENDENCY_MANIFEST_NAMES.has(base);
}

/**
 * Evaluates a PR's changed files against the approved spec's `outOfScopeFiles` and declared
 * `dependencies`. When `dependencies` is explicitly `[]`, unexpected dependency-manifest or lockfile
 * edits outside `affectedModules` are also flagged.
 */
export function evaluateScopeDeviation(input: EvaluateScopeDeviationInput): ScopeDeviationReport {
  const outOfScope = (input.outOfScopeFiles ?? []).map(normalizeScopePath).filter(Boolean);
  const affected = (input.affectedModules ?? []).map(normalizeScopePath).filter(Boolean);
  const noDepsDeclared = Array.isArray(input.dependencies) && input.dependencies.length === 0;

  const outOfScopeHits: string[] = [];
  const dependencyManifestHits: string[] = [];
  const seenOut = new Set<string>();
  const seenDeps = new Set<string>();

  for (const rawFile of input.changedFiles) {
    const file = normalizeScopePath(rawFile);
    if (!file) continue;

    const kept = !CHANGELOG.test(file) && outOfScope.some((p) => isOutOfScope(file, p));
    if (kept && !seenOut.has(file)) {
      seenOut.add(file);
      outOfScopeHits.push(file);
    }

    if (
      noDepsDeclared &&
      isDependencyManifest(file) &&
      !affected.some((mod) => matchesScopePattern(file, mod)) &&
      !seenDeps.has(file)
    ) {
      seenDeps.add(file);
      dependencyManifestHits.push(file);
    }
  }

  const hasDeviation = outOfScopeHits.length > 0 || dependencyManifestHits.length > 0;
  const parts: string[] = [];
  if (outOfScopeHits.length > 0) {
    parts.push(`out-of-scope files modified (${outOfScopeHits.join(", ")})`);
  }
  if (dependencyManifestHits.length > 0) {
    parts.push(`unexpected dependency files modified (${dependencyManifestHits.join(", ")})`);
  }
  return {
    outOfScopeHits,
    dependencyManifestHits,
    hasDeviation,
    summary: hasDeviation ? parts.join("; ") : "PR changes stay within declared spec scope.",
  };
}
