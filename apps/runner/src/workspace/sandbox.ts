import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { NetworkIsolationMode } from "@agent-rishi/contracts";
import { CommandError } from "../errors";

export interface RunnerBwrapOptions {
  projectWorkspaceRoot: string;
  cwd?: string;
  networkMode?: NetworkIsolationMode;
  extraRoPaths?: string[];
  bwrapBinary?: string;
}

/**
 * Verify that `candidatePath` resolves (`realpathSync`) inside `projectWorkspaceRoot`.
 * Blocks `../` traversal and symlink escapes out of the project's workspace.
 */
export function assertInsideWorkspaceRoot(
  candidatePath: string,
  projectWorkspaceRoot: string,
): { resolvedPath: string; resolvedRoot: string } {
  const resolvedRoot = realpathSync(resolve(projectWorkspaceRoot));
  const resolvedPath = realpathSync(resolve(candidatePath));
  const rel = relative(resolvedRoot, resolvedPath);
  if (
    rel === ".." ||
    rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) ||
    isAbsolute(rel)
  ) {
    throw new CommandError(
      "workspace_boundary_violation",
      `Path "${candidatePath}" escapes project workspace "${projectWorkspaceRoot}"`,
    );
  }
  return { resolvedPath, resolvedRoot };
}

/**
 * Build minimal Bubblewrap (`bwrap`) allowlist arguments for confining runner shells/PTYs.
 * Never binds full host `/` (`--ro-bind / /`).
 */
export function buildRunnerBwrapArgs(opts: RunnerBwrapOptions): string[] {
  const networkMode = opts.networkMode ?? "unrestricted";
  const { resolvedPath: cwd, resolvedRoot: root } = assertInsideWorkspaceRoot(
    opts.cwd ?? opts.projectWorkspaceRoot,
    opts.projectWorkspaceRoot,
  );

  const args: string[] = [
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--die-with-parent",
    "--new-session",
  ];

  if (networkMode === "isolated") {
    args.push("--unshare-net");
  }

  args.push(
    "--tmpfs",
    "/",
    "--dir",
    "/usr",
    "--dir",
    "/bin",
    "--dir",
    "/sbin",
    "--dir",
    "/lib",
    "--dir",
    "/lib64",
    "--dir",
    "/etc",
    "--dir",
    "/etc/ssl",
    "--dir",
    "/tmp",
    "--dir",
    "/sandbox-home",
  );

  for (const sysDir of ["/usr", "/bin", "/sbin", "/lib", "/lib64"]) {
    args.push("--ro-bind-try", sysDir, sysDir);
  }

  for (const etcPath of [
    "/etc/ssl/certs",
    "/etc/ca-certificates",
    "/etc/hosts",
    "/etc/nsswitch.conf",
  ]) {
    args.push("--ro-bind-try", etcPath, etcPath);
  }
  if (networkMode !== "isolated") {
    args.push("--ro-bind-try", "/etc/resolv.conf", "/etc/resolv.conf");
  }

  for (const extra of opts.extraRoPaths ?? []) {
    args.push("--ro-bind-try", extra, extra);
  }

  args.push(
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--setenv",
    "HOME",
    "/sandbox-home",
  );
  args.push("--dir", root, "--bind", root, root, "--chdir", cwd);
  return args;
}

/** Wrap a command + args inside the minimal-allowlist `bwrap` sandbox. */
export function wrapCommandWithBwrap(
  opts: RunnerBwrapOptions & { command: string; args?: string[] },
): { command: string; args: string[]; cwd: string } {
  const bwrapArgs = buildRunnerBwrapArgs(opts);
  const { resolvedPath } = assertInsideWorkspaceRoot(
    opts.cwd ?? opts.projectWorkspaceRoot,
    opts.projectWorkspaceRoot,
  );
  return {
    command: opts.bwrapBinary ?? "bwrap",
    args: [...bwrapArgs, "--", opts.command, ...(opts.args ?? [])],
    cwd: resolvedPath,
  };
}
