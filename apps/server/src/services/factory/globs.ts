import { compileGlob, type Glob, globMatches } from "@agent-rishi/contracts";

/**
 * Globs for protected paths (§10.1), over the matcher in contracts (`glob.ts`). Paths are relative
 * to the repo root. A pattern without a slash matches the base name anywhere (`LICENSE`, `*.pem`),
 * and one that names a folder covers everything below it (`src/payments`). Matching ignores case:
 * on Windows and macOS `.AGENT_RISHI/x` and `.agent-rishi/x` are the same file once checked out, so a
 * protected path can't be reached by changing its case. A pattern that can't be read matches
 * everything: these patterns hold merges back.
 */

const cache = new Map<string, Glob>();
const CACHED = 2_000;

function compiled(pattern: string): Glob {
  const known = cache.get(pattern);
  if (known !== undefined) return known;
  let p = pattern
    .trim()
    .toLowerCase()
    .replace(/\\/g, "/")
    .replace(/^(\.?\/)+/, "");
  if (!p.replace(/\/+$/, "").includes("/")) p = `**/${p}`;
  if (p.endsWith("/")) p = `${p}**`;
  const glob = compileGlob(p);
  if (cache.size >= CACHED) cache.clear();
  cache.set(pattern, glob);
  return glob;
}

/** True when `path` matches `pattern`. */
export function matchesGlob(path: string, pattern: string): boolean {
  if (!pattern.trim()) return false;
  const normalized = path.toLowerCase().replace(/\\/g, "/").replace(/^\.\//, "");
  return globMatches(normalized, compiled(pattern)) !== false;
}

/** The patterns `path` matches. */
export function matchingGlobs(path: string, patterns: readonly string[]): string[] {
  return patterns.filter((p) => matchesGlob(path, p));
}
