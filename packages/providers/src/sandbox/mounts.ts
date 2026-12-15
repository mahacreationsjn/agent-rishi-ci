import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitPaths } from "./git";
import { caches, cliFolders, hiddenInHome } from "./homes";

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

/** How a path is seen inside: read-only, writable, or as an empty folder or file. */
export type MountMode = "ro" | "rw" | "hide";
export interface Mount {
  path: string;
  mode: MountMode;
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
 * What in the temp folder holds sockets: another program's terminal (tmux), display or key agent
 * that would act for the sandboxed process outside its sandbox.
 */
function socketHolders(tmp: string): string[] {
  const list = (dir: string) => {
    try {
      return readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  return list(tmp)
    .filter(
      (entry) =>
        entry.isSocket() ||
        (entry.isDirectory() && list(path.join(tmp, entry.name)).some((e) => e.isSocket())),
    )
    .map((entry) => path.join(tmp, entry.name));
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

  const mounts = new Map<string, MountMode>();
  const add = (mode: MountMode, paths: readonly string[]) => {
    for (const p of paths) {
      const target = real(p);
      if (target && target !== "/") mounts.set(target, mode);
    }
  };
  // In this order: what is named later wins for the same path.
  add("rw", temps);
  add("hide", ["/run", ...windowsFromWsl(), ...temps.flatMap(socketHolders)]);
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
  add("rw", [...cache.writable, ...cli.writable, ...(spec.writable ?? []), ...git.writable, cwd]);
  add("ro", [...cache.protected, ...cli.protected, ...git.protected]);

  return [...mounts]
    .map(([target, mode]) => ({ path: target, mode }))
    .sort((a, b) => a.path.split("/").length - b.path.split("/").length);
}

/** Whether `target` is in a hidden folder of `mounts` and nothing nearer shows it. */
export function isHidden(mounts: readonly Mount[], target: string): boolean {
  const at = real(target) ?? target;
  return mounts.findLast((mount) => contains(mount.path, at))?.mode === "hide";
}

/** Whether a hidden path is a folder (shown empty) rather than a file. */
export const isFolder = (target: string) =>
  statSync(target, { throwIfNoEntry: false })?.isDirectory() === true;
