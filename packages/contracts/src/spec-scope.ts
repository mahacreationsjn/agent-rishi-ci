import { z } from "zod";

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
    .array(z.string().trim().min(1).max(250))
    .max(30)
    .optional()
    .describe("Repo-relative paths, directories, or globs that must not be modified by this PR"),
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

function escapeRegex(text: string): string {
  return text.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function globToRegex(pattern: string): RegExp {
  const parts = pattern.split(/(\*\*\/|\/\*\*|\*\*|\*)/g);
  const body = parts
    .map((part) => {
      if (part === "**/") return "(?:.+/)?";
      if (part === "/**") return "(?:/.*)?";
      if (part === "**") return ".*";
      if (part === "*") return "[^/]*";
      return escapeRegex(part);
    })
    .join("");
  return new RegExp(`^${body}$`);
}

/**
 * Matches a normalized repo-relative file path against a normalized scope pattern. Plain directory
 * names (e.g. `apps/desktop` or `apps/desktop/`) match exact files or anything beneath them.
 */
export function matchesScopePattern(filePath: string, rawPattern: string): boolean {
  const file = normalizeScopePath(filePath);
  const pattern = normalizeScopePath(rawPattern);
  if (!file || !pattern) return false;
  if (!pattern.includes("*")) {
    return file === pattern || file.startsWith(`${pattern}/`);
  }
  return globToRegex(pattern).test(file);
}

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

    if (outOfScope.some((pattern) => matchesScopePattern(file, pattern)) && !seenOut.has(file)) {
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
