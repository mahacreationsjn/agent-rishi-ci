import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { RelatedTestRunnerId } from "@agent-rishi/contracts";

/** Marker prefixing the JSON list written by the Vitest discovery script. */
const VITEST_MARKER = "__AGENT_RISHI_RELATED__:";

export interface ProcessInvocation {
  file: string;
  args: string[];
  stdin?: string;
}

/**
 * Small adapter interface for discovering and running tests that depend on changed source files.
 * Add a new runner by implementing this interface and adding it to `RELATED_TEST_ADAPTERS`.
 */
export interface RelatedTestAdapter {
  readonly id: RelatedTestRunnerId;
  /** True when the repository uses this runner (inspects metadata only, never executes code). */
  detect(cwd: string): boolean;
  /** Build an argv invocation (no shell) that discovers related test files. */
  discoverPlan(cwd: string, changedFiles: readonly string[]): ProcessInvocation;
  /** Parse discovery stdout into repo-relative forward-slash test file paths (null if malformed). */
  parseDiscovered(stdout: string, cwd: string): string[] | null;
  /** Build an argv invocation (no shell) that runs a batch of discovered test files. */
  runPlan(cwd: string, files: readonly string[]): ProcessInvocation;
}

interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  jest?: unknown;
  bin?: string | Record<string, string>;
}

function readPackageJson(cwd: string): PackageJson | null {
  const path = join(cwd, "package.json");
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PackageJson;
  } catch {
    return null;
  }
}

function hasDep(pkg: PackageJson | null, name: string): boolean {
  return Boolean(pkg?.dependencies?.[name] || pkg?.devDependencies?.[name]);
}

function anyConfigExists(cwd: string, names: readonly string[]): boolean {
  return names.some((name) => existsSync(join(cwd, name)));
}

function resolvePackageBin(cwd: string, pkgName: string, fallbackRel: string): string | null {
  try {
    const req = createRequire(join(cwd, "package.json"));
    const pkgPath = req.resolve(`${pkgName}/package.json`);
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as PackageJson;
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.[pkgName];
    const candidate = resolve(dirname(pkgPath), bin ?? fallbackRel);
    return existsSync(candidate) ? candidate : null;
  } catch {
    const direct = resolve(cwd, "node_modules", pkgName, fallbackRel);
    return existsSync(direct) ? direct : null;
  }
}

/** Normalize paths to forward slashes relative to `cwd`; drops anything escaping `cwd`. */
export function normalizeRepoFiles(cwd: string, raw: readonly string[]): string[] {
  const root = resolve(cwd);
  const out = new Set<string>();
  for (const entry of raw) {
    const trimmed = entry.trim();
    if (!trimmed || trimmed.includes("\0")) continue;
    const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed);
    const rel = relative(root, abs);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
    out.add(rel.replaceAll("\\", "/"));
  }
  return [...out];
}

const VITEST_DISCOVER_SCRIPT = `
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";

const cwd = process.cwd();
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const changed = JSON.parse(raw || "[]");
const related = changed.map((p) => resolve(cwd, p).replaceAll("\\\\", "/"));

const req = createRequire(join(cwd, "package.json"));
const vitestEntry = req.resolve("vitest/node");
const { createVitest } = await import(pathToFileURL(vitestEntry).href);

const vitest = await createVitest({
  root: cwd,
  run: true,
  watch: false,
  related,
  silent: true,
  reporters: [],
});
try {
  const specs = await vitest.getRelevantTestSpecifications();
  const files = [...new Set(specs.map((s) => s.moduleId))];
  process.stdout.write("\\n${VITEST_MARKER}" + JSON.stringify(files) + "\\n");
} finally {
  await vitest.close();
}
`;

const VITEST_CONFIGS = [
  "vitest.config.ts",
  "vitest.config.mts",
  "vitest.config.cts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vitest.config.cjs",
];

const JEST_CONFIGS = [
  "jest.config.ts",
  "jest.config.mts",
  "jest.config.cts",
  "jest.config.js",
  "jest.config.mjs",
  "jest.config.cjs",
  "jest.config.json",
];

export const vitestAdapter: RelatedTestAdapter = {
  id: "vitest",
  detect(cwd) {
    const pkg = readPackageJson(cwd);
    if (hasDep(pkg, "vitest")) return true;
    if (/\bvitest\b/i.test(pkg?.scripts?.test ?? "")) return true;
    return anyConfigExists(cwd, VITEST_CONFIGS);
  },
  discoverPlan(_cwd, changedFiles) {
    return {
      file: process.execPath,
      args: ["--input-type=module", "-e", VITEST_DISCOVER_SCRIPT],
      stdin: JSON.stringify(changedFiles),
    };
  },
  parseDiscovered(stdout, cwd) {
    const lines = stdout.split(/\r?\n/);
    const line = [...lines].reverse().find((l) => l.startsWith(VITEST_MARKER));
    if (!line) return null;
    try {
      const parsed = JSON.parse(line.slice(VITEST_MARKER.length)) as unknown;
      if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === "string")) return null;
      return normalizeRepoFiles(cwd, parsed);
    } catch {
      return null;
    }
  },
  runPlan(cwd, files) {
    const bin = resolvePackageBin(cwd, "vitest", "vitest.mjs");
    if (!bin) throw new Error("Cannot find module 'vitest' in worktree");
    return { file: process.execPath, args: [bin, "run", "--no-color", ...files] };
  },
};

export const jestAdapter: RelatedTestAdapter = {
  id: "jest",
  detect(cwd) {
    const pkg = readPackageJson(cwd);
    if (hasDep(pkg, "jest") || pkg?.jest !== undefined) return true;
    if (/\bjest\b/i.test(pkg?.scripts?.test ?? "")) return true;
    return anyConfigExists(cwd, JEST_CONFIGS);
  },
  discoverPlan(cwd, changedFiles) {
    const bin = resolvePackageBin(cwd, "jest", "bin/jest.js");
    if (!bin) throw new Error("Cannot find module 'jest' in worktree");
    return {
      file: process.execPath,
      args: [bin, "--findRelatedTests", "--listTests", "--passWithNoTests", ...changedFiles],
    };
  },
  parseDiscovered(stdout, cwd) {
    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    return normalizeRepoFiles(cwd, lines).filter((rel) => existsSync(resolve(cwd, rel)));
  },
  runPlan(cwd, files) {
    const bin = resolvePackageBin(cwd, "jest", "bin/jest.js");
    if (!bin) throw new Error("Cannot find module 'jest' in worktree");
    return {
      file: process.execPath,
      args: [bin, "--runTestsByPath", "--passWithNoTests", ...files],
    };
  },
};

export const RELATED_TEST_ADAPTERS: readonly RelatedTestAdapter[] = [vitestAdapter, jestAdapter];

export function detectRelatedTestAdapter(cwd: string): RelatedTestAdapter | null {
  return RELATED_TEST_ADAPTERS.find((a) => a.detect(cwd)) ?? null;
}

export function adapterById(id: RelatedTestRunnerId): RelatedTestAdapter {
  const found = RELATED_TEST_ADAPTERS.find((a) => a.id === id);
  if (!found) throw new Error(`Unsupported related test runner: ${id}`);
  return found;
}
