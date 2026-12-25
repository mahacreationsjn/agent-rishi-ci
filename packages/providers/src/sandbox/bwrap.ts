import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isFolder, type SandboxSpec, sandboxMounts } from "./mounts";

const ONLY_LINUX = "The OS sandbox for agents works on Linux and WSL only";

/** Every sandbox's own process, IPC and user namespaces; it ends with the process that began it. */
const BASE = [
  "--die-with-parent",
  // Its own terminal session, so it can't type into the terminal Agent Rishi was started from.
  "--new-session",
  "--unshare-user",
  "--unshare-pid",
  "--unshare-ipc",
  // Bubblewrap leaves them to a process started by root, which could undo the mounts below.
  "--cap-drop",
  "ALL",
  "--ro-bind",
  "/",
  "/",
  "--dev",
  "/dev",
  "--proc",
  "/proc",
];

type Attempt = { error?: Error; status: number | null; stderr: string };

const attempt = (): Attempt =>
  spawnSync("bwrap", [...BASE, "--", "/bin/sh", "-c", "true"], {
    encoding: "utf8",
    timeout: 10_000,
  });

let working = false;

/**
 * Why agents can't run in a sandbox on this machine, or null when they can: a real Bubblewrap
 * sandbox is started to find out. Only a success is remembered, so installing Bubblewrap or
 * allowing it helps without a restart.
 */
export function osSandboxProblem(
  opts: { platform?: NodeJS.Platform; run?: () => Attempt } = {},
): string | null {
  if ((opts.platform ?? process.platform) !== "linux") return ONLY_LINUX;
  if (working && !opts.run) return null;
  const result = (opts.run ?? attempt)();
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    return "Bubblewrap isn't installed: install your system's `bubblewrap` package";
  }
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ?? result.stderr.trim();
    return `The system blocks Bubblewrap (${detail || `exit ${result.status}`}): allow unprivileged user namespaces for \`bwrap\``;
  }
  if (!opts.run) working = true;
  return null;
}

/**
 * `file` with `args`, run in a Bubblewrap sandbox: the system is read-only, and only what `spec`
 * names is writable (`./mounts`). The network is the machine's own. Throws where there is no
 * sandbox, so nothing asked to run in one ever runs outside it.
 */
export function sandboxedCommand(
  file: string,
  args: readonly string[],
  spec: SandboxSpec & { platform?: NodeJS.Platform },
): [string, string[]] {
  if ((spec.platform ?? process.platform) !== "linux") throw new Error(ONLY_LINUX);
  const mounts = sandboxMounts(spec);
  const binds = mounts.flatMap(({ path, mode, from, optional }) => {
    if (mode === "own") return from ? ["--bind", from, path] : ["--tmpfs", path];
    if (mode === "rw") return ["--bind", path, path];
    if (mode === "ro") return [optional ? "--ro-bind-try" : "--ro-bind", path, path];
    if (mode === "listed") return ["--tmpfs", path];
    if (mode === "link") return ["--symlink", from as string, path];
    return isFolder(path) ? ["--tmpfs", path] : ["--ro-bind", "/dev/null", path];
  });
  // Last, once what is inside them is mounted: a write there fails instead of getting lost.
  const sealed = mounts
    .filter(({ path, mode }) => mode === "listed" || (mode === "hide" && isFolder(path)))
    .flatMap(({ path }) => ["--remount-ro", path]);
  return [
    "bwrap",
    [...BASE, ...binds, ...sealed, "--chdir", realpathSync(spec.cwd), "--", file, ...args],
  ];
}
