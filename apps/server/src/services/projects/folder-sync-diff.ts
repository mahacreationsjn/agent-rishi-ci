import type { Exec } from "../exec";
import {
  type FolderGitOptions,
  type FolderTarget,
  folderEntryExists,
  joinFolderPath,
  LARGE_GIT_OUTPUT,
  normalizeFolderTarget,
  runFolderGit,
} from "./folder-sync-exec";

const LFS_POINTER_PREFIX = Buffer.from("version https://git-lfs.github.com/spec/v1", "utf8");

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

/** Parse `git cat-file --batch` stdout buffer and return true if any blob is an LFS pointer. */
export function batchContainsLfsPointer(buf: Buffer): boolean {
  let offset = 0;
  while (offset < buf.length) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl < 0) break;
    const header = buf.subarray(offset, nl).toString("utf8");
    const parts = header.split(" ");
    offset = nl + 1;
    if (parts[1] === "missing" || parts.length < 3) continue;
    const size = Number(parts[2]);
    if (!Number.isFinite(size) || size < 0 || offset + size > buf.length) break;
    const content = buf.subarray(offset, offset + size);
    if (
      content.length >= LFS_POINTER_PREFIX.length &&
      content.subarray(0, LFS_POINTER_PREFIX.length).equals(LFS_POINTER_PREFIX)
    ) {
      return true;
    }
    offset += size + 1; // skip trailing newline after object body
  }
  return false;
}

/** True when incoming commits touch LFS-tracked files or LFS pointer blobs (batched via stdin). */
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
  if (inspection.changedBlobs.length === 0) return false;
  const uniqueBlobs = [...new Set(inspection.changedBlobs)];
  const sizes = await runFolderGit(
    exec,
    folder,
    ["cat-file", "--batch-check=%(objectname)\t%(objecttype)\t%(objectsize)"],
    { ...opts, input: `${uniqueBlobs.join("\n")}\n`, maxOutput: LARGE_GIT_OUTPUT },
  );
  if ("error" in sizes || sizes.result.code !== 0) return false;
  const candidates: string[] = [];
  for (const line of sizes.result.stdout.split(/\r?\n/)) {
    const [sha, type, sizeStr] = line.split("\t");
    const size = Number(sizeStr);
    if (sha && type === "blob" && Number.isFinite(size) && size > 0 && size <= 1024) {
      candidates.push(sha);
    }
  }
  if (candidates.length === 0) return false;
  const batch = await runFolderGit(exec, folder, ["cat-file", "--batch"], {
    ...opts,
    input: `${candidates.join("\n")}\n`,
    maxOutput: LARGE_GIT_OUTPUT,
  });
  if ("error" in batch || batch.result.code !== 0) return false;
  const raw = batch.result.stdoutBuf ?? Buffer.from(batch.result.stdout, "utf8");
  return batchContainsLfsPointer(raw);
}

function parentSegments(relPath: string): string[] {
  const parts = relPath.split("/");
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}

/**
 * Whether a path of a commit meets one of the `existing` files: the same path, one inside it or a
 * folder above it. Looks each path up instead of comparing every pair.
 */
function collisionIndex(
  existing: readonly string[],
  norm: (path: string) => string,
): (added: string) => boolean {
  const files = new Set(existing.map(norm));
  const folders = new Set([...files].flatMap(parentSegments));
  return (added) => {
    const path = norm(added);
    return files.has(path) || folders.has(path) || parentSegments(path).some((p) => files.has(p));
  };
}

/**
 * Check `addedPaths` against untracked AND ignored files (e.g. `.env`), including parent-file
 * and child-directory collisions. Uses batched list commands with zero commit paths on argv.
 */
export async function checkPathCollisions(
  exec: Exec,
  rawFolder: FolderTarget,
  headSha: string,
  untrackedPaths: readonly string[],
  addedPaths: readonly string[],
  gitOpts?: FolderGitOptions,
): Promise<string | null> {
  if (addedPaths.length === 0) return null;
  const platform = gitOpts?.platform ?? process.platform;
  const folder = normalizeFolderTarget(rawFolder, platform);
  const caseInsensitive = folder.kind === "local" && platform === "win32";
  const norm = (p: string) => (caseInsensitive ? p.toLowerCase() : p);
  const inTheWay = collisionIndex(untrackedPaths, norm);
  const untracked = addedPaths.find(inTheWay);
  if (untracked !== undefined) return untracked;

  // One call, with zero commit paths on argv. `--directory` names a wholly ignored folder once
  // (`node_modules/`) instead of its files, which can be hundreds of thousands.
  const ignored = await runFolderGit(
    exec,
    folder,
    ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
    { ...gitOpts, readOnly: true, maxOutput: LARGE_GIT_OUTPUT },
  );
  if (!("error" in ignored) && ignored.result.code === 0) {
    const listed = ignored.result.stdout.split("\0").filter(Boolean);
    const isDir = (p: string) => p.endsWith("/");
    // What a listed folder holds isn't known here. A local folder is looked at below; in WSL a
    // new file inside it counts as in the way.
    const whole = listed.filter(isDir).map((p) => p.slice(0, -1));
    const files = listed.filter((p) => !isDir(p));
    const hit = addedPaths.find(
      collisionIndex(folder.kind === "wsl" ? [...files, ...whole] : files, norm),
    );
    if (hit !== undefined) return hit;
    const folders = new Set(whole.flatMap((p) => [p, ...parentSegments(p)]).map(norm));
    const replaced = addedPaths.find((p) => folders.has(norm(p)));
    if (replaced !== undefined) return replaced;
  }

  // On local folders, do an in-process lstat fallback against HEAD's tree (no extra processes).
  if (folder.kind === "local") {
    const tree = await runFolderGit(exec, folder, ["ls-tree", "-r", "-z", "--name-only", headSha], {
      ...gitOpts,
      readOnly: true,
      maxOutput: LARGE_GIT_OUTPUT,
    });
    const tracked = new Set(
      !("error" in tree) && tree.result.code === 0
        ? tree.result.stdout.split("\0").filter(Boolean)
        : [],
    );
    for (const added of addedPaths) {
      const absAdded = joinFolderPath(folder, folder.path, added);
      if (
        !tracked.has(added) &&
        (await folderEntryExists(exec, folder, absAdded, "any", gitOpts))
      ) {
        return added;
      }
      for (const parent of parentSegments(added)) {
        const absParent = joinFolderPath(folder, folder.path, parent);
        if (await folderEntryExists(exec, folder, absParent, "file", gitOpts)) return parent;
      }
    }
  }
  return null;
}
