import {
  type Dirent,
  existsSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { hasGitFolder } from "../util/git-head";
import { gitPaths } from "./git";
import { holdProtected, refuseLinks } from "./hold";
import { caches, cliFolders, hiddenInHome } from "./homes";
import { privateFolders } from "./private";

/** What a sandboxed process may reach beyond the system's own files. */
export interface SandboxSpec {
  /** Its working directory: writable. */
  cwd: string;
  /** Agent Rishi's data folder: hidden, except what `cwd`, `writable` and `readable` name in it. */
  agentRishiHome?: string;
  /** Folders to hide as well, such as the other projects'. One that holds the home is skipped. */
  hide?: readonly string[];
  /** More folders it may write. */
  writable?: readonly string[];
  /** Files and folders it may read although they are in a hidden one. */
  readable?: readonly string[];
  /** The agent CLI it runs, whose own folder it gets. */
  provider?: string;
  /** Defaults: the user's home, this process's environment and the system's temp folders. */
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  tmp?: string;
}

/**
 * How a path is seen inside: read-only, writable, as an empty folder or file, as a writable
 * folder of the sandbox's own, as a folder that holds only what it held at the start (`listed`),
 * or as a symlink in one of those.
 */
export type MountMode = "ro" | "rw" | "hide" | "own" | "listed" | "link";
export interface Mount {
  path: string;
  mode: MountMode;
  /**
   * For `own`: the folder shown there; without one, an empty one that ends with the process. For
   * `link`: what the symlink says.
   */
  from?: string;
  /** Left out when it is gone by the time the sandbox starts. */
  optional?: boolean;
}

const contains = (dir: string, target: string) =>
  dir === target || target.startsWith(dir.endsWith("/") ? dir : `${dir}/`);

/** A path with its symlinks resolved, or undefined when there is nothing at it. */
function real(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

function ensureFolder(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    // Not there and not ours to make: it is left out.
  }
}

/**
 * Windows seen from WSL: its drives (with the Windows user's own files), and the folders with
 * Docker Desktop's and the display's sockets. The interop socket that starts Windows programs is
 * in `/run`, which is always hidden.
 */
function windowsFromWsl(): string[] {
  if (!existsSync("/run/WSL")) return [];
  const drives = readdirSync("/mnt").filter((name) => /^([a-z]|wsl|wslg)$/.test(name));
  return drives.map((name) => `/mnt/${name}`);
}

/** Parts of `/run` and other hidden folders that programs need: name lookup and tool folders. */
function neededFromHidden(env: NonNullable<SandboxSpec["env"]>): string[] {
  const tools = (env.PATH ?? "").split(":").filter((dir) => dir.startsWith("/run/"));
  return ["/etc/resolv.conf", "/run/current-system", "/run/wrappers", ...tools];
}

/**
 * The mounts of a sandbox, on top of a read-only view of the whole system. The most specific one
 * decides, so a hidden folder can hold a writable one and that a read-only file.
 */
export function sandboxMounts(spec: SandboxSpec): Mount[] {
  const home = real(spec.home ?? os.homedir()) ?? "/";
  const env = spec.env ?? process.env;
  const cwd = real(spec.cwd);
  if (!cwd) throw new Error(`The folder to sandbox isn't there: ${spec.cwd}`);
  const temps = spec.tmp ? [spec.tmp] : ["/tmp", "/var/tmp", os.tmpdir()];
  const cli = cliFolders(spec.provider, home, env);
  for (const dir of [...cli.writable, ...cli.own]) ensureFolder(dir);
  holdProtected(cli.protected);
  const git = gitPaths(cwd);
  // The other folders it may write can be repositories too, whose hooks run outside.
  const repositories = (spec.writable ?? []).filter(hasGitFolder).map((dir) => real(dir) ?? dir);
  const kept = [
    ...cli.protected.map((p) => p.path),
    ...git.protected,
    ...repositories.flatMap((dir) => gitPaths(dir).protected),
  ];
  refuseLinks(kept);
  const cache = caches(home, env);

  const mounts: Mounts = new Map();
  const add = (mode: MountMode, paths: readonly string[], from?: (target: string) => string) => {
    for (const p of paths) {
      const target = real(p);
      if (target && target !== "/") mounts.set(target, { mode, from: from?.(target) });
    }
  };
  const data = spec.agentRishiHome;
  const store = (kind: "tmp" | "cache", owner: string) =>
    data ? privateFolders(data, kind, owner) : undefined;
  // In this order: what is named later wins for the same path.
  // Its own temp folder: the user's holds other programs' files and the sockets that control them
  // (a terminal, a key agent), which would act for it outside its sandbox.
  add("own", temps, store("tmp", cwd));
  add("hide", ["/run", ...windowsFromWsl()]);
  const credentials = hiddenInHome(home, env, cli.writable);
  add("hide", credentials);
  const asked = [...(spec.hide ?? []), ...(spec.agentRishiHome ? [spec.agentRishiHome] : [])];
  // Hiding the home, or a folder above it, would take away the tools installed in it.
  add(
    "hide",
    asked.filter((p) => !contains(real(p) ?? p, home)),
  );
  add("ro", [...neededFromHidden(env), ...(spec.readable ?? [])]);
  // A folder inside a checkout: the rest of it can be read, as git needs.
  if (git.checkout && !contains(git.checkout, home)) add("ro", [git.checkout]);
  add("own", cache.own, store("cache", git.common ?? cwd));
  add("rw", [...cli.writable, ...(spec.writable ?? []), ...git.writable, cwd]);
  add("own", cli.own);
  add("ro", [...cache.shown, ...kept]);
  listFolders(mounts, home, [...credentials, ...asked]);

  return inOrder(mounts);
}

type Mounts = Map<string, Omit<Mount, "path">>;

const inOrder = (mounts: Mounts): Mount[] =>
  [...mounts]
    .map(([target, mount]) => ({ path: target, ...mount }))
    .sort((a, b) => a.path.split("/").length - b.path.split("/").length);

/** Bubblewrap takes 9,000 arguments, three for each of these. */
const MOST_LISTED = 2000;

/**
 * Show the folders that hold something hidden (the home, the folder the projects are in) with
 * only what they hold now. What is hidden may not be there yet: a project added later, a cloud
 * sign-in made while the agent runs. A hidden file can also be replaced, and the cover over it
 * goes with the old one.
 */
function listFolders(mounts: Mounts, home: string, hidden: readonly string[]): void {
  const folders = new Set<string>();
  for (const target of hidden) {
    for (let dir = path.dirname(target); dir !== path.dirname(dir); dir = path.dirname(dir)) {
      if (dir !== home && contains(dir, home)) break;
      const at = real(dir);
      if (at) folders.add(at);
      if (!contains(home, dir)) break;
    }
  }
  let left = MOST_LISTED;
  for (const dir of [...folders].sort((a, b) => a.length - b.length)) {
    const nearest = inOrder(mounts).findLast((mount) => contains(mount.path, dir));
    // Shown or hidden as a whole already.
    if (dir === "/" || (nearest && nearest.mode !== "listed") || !isFolder(dir)) continue;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    left -= entries.length;
    if (left < 0) return;
    mounts.set(dir, { mode: "listed" });
    for (const entry of entries) {
      const at = path.join(dir, entry.name);
      if (mounts.has(at) || folders.has(at)) continue;
      if (!entry.isSymbolicLink()) mounts.set(at, { mode: "ro", optional: true });
      else mounts.set(at, { mode: "link", from: readlinkSync(at) });
    }
  }
}

/** Whether `target` isn't seen inside: it is in a hidden or replaced folder, and nothing nearer shows it. */
export function isHidden(mounts: readonly Mount[], target: string): boolean {
  const at = real(target) ?? target;
  const nearest = mounts.findLast((mount) => contains(mount.path, at));
  if (nearest?.mode === "listed") return nearest.path !== at;
  return nearest?.mode === "hide" || nearest?.mode === "own";
}

/** Whether a hidden path is a folder (shown empty) rather than a file. */
export const isFolder = (target: string) =>
  statSync(target, { throwIfNoEntry: false })?.isDirectory() === true;
