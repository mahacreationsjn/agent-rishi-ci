import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import { gitPaths } from "./git";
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
 * How a path is seen inside: read-only, writable, as an empty folder or file, or as a writable
 * folder of the sandbox's own.
 */
export type MountMode = "ro" | "rw" | "hide" | "own";
export interface Mount {
  path: string;
  mode: MountMode;
  /** For `own`: the folder shown there; without one, an empty one that ends with the process. */
  from?: string;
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
  for (const dir of cli.writable) ensureFolder(dir);
  const git = gitPaths(cwd);
  const cache = caches(home, env);

  const mounts = new Map<string, Omit<Mount, "path">>();
  const add = (mode: MountMode, paths: readonly string[], from?: (target: string) => string) => {
    for (const p of paths) {
      const target = real(p);
      if (target && target !== "/") mounts.set(target, { mode, from: from?.(target) });
    }
  };
  const data = spec.agentRishiHome;
  const kept = (kind: "tmp" | "cache", owner: string) =>
    data ? privateFolders(data, kind, owner) : undefined;
  // In this order: what is named later wins for the same path.
  // Its own temp folder: the user's holds other programs' files and the sockets that control them
  // (a terminal, a key agent), which would act for it outside its sandbox.
  add("own", temps, kept("tmp", cwd));
  add("hide", ["/run", ...windowsFromWsl()]);
  add("hide", hiddenInHome(home, env, cli.writable));
  const asked = [...(spec.hide ?? []), ...(spec.agentRishiHome ? [spec.agentRishiHome] : [])];
  // Hiding the home, or a folder above it, would take away the tools installed in it.
  add(
    "hide",
    asked.filter((p) => !contains(real(p) ?? p, home)),
  );
  add("ro", [...neededFromHidden(env), ...(spec.readable ?? [])]);
  // A folder inside a checkout: the rest of it can be read, as git needs.
  if (git.checkout && !contains(git.checkout, home)) add("ro", [git.checkout]);
  add("own", cache.own, kept("cache", git.common ?? cwd));
  add("rw", [...cli.writable, ...(spec.writable ?? []), ...git.writable, cwd]);
  add("ro", [...cache.shown, ...cli.protected, ...git.protected]);

  return [...mounts]
    .map(([target, mount]) => ({ path: target, ...mount }))
    .sort((a, b) => a.path.split("/").length - b.path.split("/").length);
}

/** Whether `target` isn't seen inside: it is in a hidden or replaced folder, and nothing nearer shows it. */
export function isHidden(mounts: readonly Mount[], target: string): boolean {
  const at = real(target) ?? target;
  const mode = mounts.findLast((mount) => contains(mount.path, at))?.mode;
  return mode === "hide" || mode === "own";
}

/** Whether a hidden path is a folder (shown empty) rather than a file. */
export const isFolder = (target: string) =>
  statSync(target, { throwIfNoEntry: false })?.isDirectory() === true;
