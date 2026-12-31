import type { Exec } from "../exec";
import {
  type FolderGitOptions,
  type FolderTarget,
  folderEntryExists,
  joinFolderPath,
  runFolderGit,
} from "./folder-sync-exec";

const LFS_POINTER_PREFIX = "version https://git-lfs.github.com/spec/v1";

export interface DiffInspection {
  submoduleUpdate: boolean;
  addedPaths: string[];
  changedPaths: string[];
  changedBlobs: string[];
}

/** Inspect `git diff-tree -r -M --no-commit-id --raw -z` between `headSha` and `targetSha`. */
export function parseDiffTreeRawZ(stdout: string): DiffInspection {
  const tokens = stdout.split("\0");
  let submoduleUpdate = false;
  const addedPaths: string[] = [];
  const changedPaths: string[] = [];
  const changedBlobs: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const meta = tokens[i];
    if (!meta?.startsWith(":")) continue;
    const [oldMode = "", newMode = "", _oldSha = "", newSha = "", status = ""] = meta
      .slice(1)
      .split(" ");
    const code = status[0] ?? "";
    const firstPath = tokens[++i] ?? "";
    const targetPath = code === "R" || code === "C" ? (tokens[++i] ?? firstPath) : firstPath;
    if (!targetPath) continue;
    if (
      firstPath === ".gitmodules" ||
      targetPath === ".gitmodules" ||
      oldMode === "160000" ||
      newMode === "160000"
    ) {
      submoduleUpdate = true;
    }
    if (code !== "D") {
      changedPaths.push(targetPath);
      if (newMode !== "160000" && newMode !== "120000" && !/^0+$/.test(newSha)) {
        changedBlobs.push(newSha);
      }
    }
    if (code === "A" || code === "T" || code === "R" || code === "C") {
      addedPaths.push(targetPath);
    }
  }
  return { submoduleUpdate, addedPaths, changedPaths, changedBlobs };
}

function globMatches(pattern: string, filePath: string): boolean {
  const base = filePath.split("/").at(-1) ?? filePath;
  const escaped = pattern
    .split("**")
    .map((part) =>
      part
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]"),
    )
    .join(".*");
  const target = pattern.includes("/") ? filePath : base;
  return new RegExp(`^${escaped}$`).test(target);
}

function gitattributesMatchesLfs(content: string, changedPaths: readonly string[]): boolean {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !/\bfilter=lfs\b/i.test(line)) continue;
    const pattern = line.split(/\s+/)[0];
    if (pattern && changedPaths.some((p) => globMatches(pattern, p))) return true;
  }
  return false;
}

/** True when incoming commits touch LFS-tracked files or LFS pointer blobs. */
export async function needsLfsUpdate(
  exec: Exec,
  folder: FolderTarget,
  cwd: string | undefined,
  headSha: string,
  targetSha: string,
  inspection: DiffInspection,
  gitOpts?: FolderGitOptions,
): Promise<boolean> {
  const opts = { ...gitOpts, cwd, readOnly: true };
  if (inspection.changedPaths.includes(".gitattributes")) {
    const attrs = await runFolderGit(exec, folder, ["show", `${targetSha}:.gitattributes`], opts);
    if (
      !("error" in attrs) &&
      attrs.result.code === 0 &&
      /\bfilter=lfs\b/i.test(attrs.result.stdout)
    ) {
      return true;
    }
  }
  for (const rev of [headSha, targetSha]) {
    const attrs = await runFolderGit(exec, folder, ["show", `${rev}:.gitattributes`], opts);
    if (
      !("error" in attrs) &&
      attrs.result.code === 0 &&
      gitattributesMatchesLfs(attrs.result.stdout, inspection.changedPaths)
    ) {
      return true;
    }
  }
  for (const sha of inspection.changedBlobs) {
    const sizeRes = await runFolderGit(exec, folder, ["cat-file", "-s", sha], opts);
    if ("error" in sizeRes || sizeRes.result.code !== 0) continue;
    const size = Number(sizeRes.result.stdout.trim());
    if (!Number.isFinite(size) || size === 0 || size > 1024) continue;
    const blob = await runFolderGit(exec, folder, ["cat-file", "-p", sha], opts);
    if (
      !("error" in blob) &&
      blob.result.code === 0 &&
      blob.result.stdout.startsWith(LFS_POINTER_PREFIX)
    ) {
      return true;
    }
  }
  return false;
}

function parentSegments(relPath: string): string[] {
  const parts = relPath.split("/");
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}

/**
 * Check `addedPaths` against both untracked files AND ignored files (e.g. `.env`), including
 * parent-file and child-directory collisions, so nothing local can ever be overwritten.
 */
export async function checkPathCollisions(
  exec: Exec,
  folder: FolderTarget,
  headSha: string,
  untrackedPaths: readonly string[],
  addedPaths: readonly string[],
  gitOpts?: FolderGitOptions,
): Promise<string | null> {
  if (addedPaths.length === 0) return null;
  const caseInsensitive =
    folder.kind === "local" && (gitOpts?.platform ?? process.platform) === "win32";
  const norm = (p: string) => (caseInsensitive ? p.toLowerCase() : p);
  const collides = (a: string, b: string) => {
    const na = norm(a);
    const nb = norm(b);
    return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
  };
  for (const added of addedPaths) {
    for (const u of untrackedPaths) {
      if (collides(added, u)) return added;
    }
  }
  const candidates = [...new Set(addedPaths.flatMap((p) => [p, ...parentSegments(p)]))];
  const ignored = await runFolderGit(
    exec,
    folder,
    ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ...candidates],
    { ...gitOpts, readOnly: true },
  );
  if (!("error" in ignored) && ignored.result.code === 0) {
    const ignoredList = ignored.result.stdout.split("\0").filter(Boolean);
    for (const added of addedPaths) {
      for (const ig of ignoredList) {
        if (collides(added, ig)) return added;
      }
    }
  }
  for (const added of addedPaths) {
    const tracked = await runFolderGit(exec, folder, ["cat-file", "-e", `${headSha}:${added}`], {
      ...gitOpts,
      readOnly: true,
    });
    const inHead = !("error" in tracked) && tracked.result.code === 0;
    const absAdded = joinFolderPath(folder, folder.path, added);
    if (!inHead && (await folderEntryExists(exec, folder, absAdded, "any", gitOpts))) {
      return added;
    }
    for (const parent of parentSegments(added)) {
      const absParent = joinFolderPath(folder, folder.path, parent);
      if (await folderEntryExists(exec, folder, absParent, "file", gitOpts)) return parent;
    }
  }
  return null;
}
