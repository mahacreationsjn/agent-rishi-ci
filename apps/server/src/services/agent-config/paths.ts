import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname, join, parse, relative, resolve, sep } from "node:path";
import { claudeMemoryDir } from "@agent-rishi/providers";
import { resolveInside } from "../files/path-guard";

export { claudeProjectSlug, findGitRoot, mainRepoRoot } from "@agent-rishi/providers";

/**
 * The project's Claude auto-memory folder (§12.4): `autoMemoryDirectory` from the user's
 * `~/.claude/settings.json` when set, else `~/.claude/projects/<slug>/memory`. The slug comes
 * from the git repository root, so every worktree of a repo shares one folder.
 */
export function claudeAutoMemoryDir(home: string, repoRoot: string): string {
  return claudeMemoryDir(join(home, ".claude"), repoRoot, home);
}

/** `dir` and its ancestors, nearest first, up to the filesystem root. */
export function ancestors(dir: string): string[] {
  const out: string[] = [];
  let current = resolve(dir);
  for (;;) {
    out.push(current);
    const parent = dirname(current);
    if (parent === current) return out;
    current = parent;
  }
}

/** Directories from `root` down to `cwd` (inclusive); just `[cwd]` when cwd is not inside. */
export function dirsFromRootTo(root: string, cwd: string): string[] {
  const rel = relative(root, cwd);
  if (rel.startsWith("..") || parse(rel).root) return [resolve(cwd)];
  const parts = rel ? rel.split(sep) : [];
  return [resolve(root), ...parts.map((_, i) => join(root, ...parts.slice(0, i + 1)))];
}

/** `/`-separated path of `path` relative to `root`. */
export function toRelative(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

export function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The first `bytes` of a file as text, without reading the rest. Only of a plain file: a repository
 * can have a pipe or a device there, which would never end.
 */
export function readHead(file: string, bytes: number): string {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if (!fstatSync(fd).isFile()) throw new Error("not a plain file");
    const buf = Buffer.alloc(bytes);
    return buf.subarray(0, readSync(fd, buf, 0, bytes, 0)).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Whether `path` is in `root` in truth, also where a link leads out of it. */
export function staysInside(root: string, path: string): boolean {
  try {
    resolveInside(root, path);
    return true;
  } catch {
    return false;
  }
}

/** `name` and `description` from a markdown file's YAML front matter (simple keys only). */
export function frontMatter(file: string): { name?: string; description?: string } {
  let text: string;
  try {
    text = readHead(file, 8_000);
  } catch {
    return {};
  }
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  if (!block) return {};
  const out: { name?: string; description?: string } = {};
  for (const key of ["name", "description"] as const) {
    const m = new RegExp(`^${key}:\\s*(.+)$`, "m").exec(block);
    const value = m?.[1]?.trim().replace(/^["']|["']$/g, "");
    if (value && value !== ">" && value !== "|") out[key] = value;
  }
  return out;
}
