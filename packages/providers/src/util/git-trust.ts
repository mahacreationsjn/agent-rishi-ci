import path from "node:path";

/**
 * WSL folders seen from Windows (`\\wsl.localhost\<distro>\...`, `\\wsl$\...`). Git for Windows
 * can't read who owns a file there, so it refuses every repository in them as having "dubious
 * ownership". `%(prefix)/` is how Git for Windows writes a network path in `safe.directory`.
 */
const WSL_FOLDERS = ["%(prefix)///wsl.localhost/*", "%(prefix)///wsl$/*"];

/**
 * The `safe.directory` values Agent Rishi adds for git on Windows: WSL folders and, with `home`,
 * its own worktrees, which git refuses too when their repository is in WSL. Never `*`: elsewhere
 * git's ownership check still protects the user. None on other systems, where it works.
 */
export function gitTrustedFolders(
  opts: { home?: string; platform?: NodeJS.Platform } = {},
): string[] {
  if ((opts.platform ?? process.platform) !== "win32") return [];
  if (!opts.home) return WSL_FOLDERS;
  const worktrees = path.win32.join(opts.home, "wt").replaceAll("\\", "/");
  return [...WSL_FOLDERS, `${worktrees}/*`];
}

/** The same trust as `-c` options, for one git command. */
export function gitTrustArgs(platform?: NodeJS.Platform): string[] {
  return gitTrustedFolders({ platform }).flatMap((folder) => ["-c", `safe.directory=${folder}`]);
}

/**
 * Trust `gitTrustedFolders` in `env` through `GIT_CONFIG_PARAMETERS`, the variable git itself
 * hands its `-c` options on with, so every git started with it (by Agent Rishi, an agent, a
 * terminal, a setup script) works in those folders and the user's git configuration stays as it
 * is. One variable on purpose: agent CLIs drop variables with `KEY` in their name from their
 * shells, and git stops working when `GIT_CONFIG_COUNT` is left without its `GIT_CONFIG_KEY_n`.
 * What the variable already holds is kept, and a folder in it isn't added again.
 */
export function trustGitFolders(
  env: NodeJS.ProcessEnv,
  opts: { home?: string; platform?: NodeJS.Platform } = {},
): void {
  let parameters = env.GIT_CONFIG_PARAMETERS ?? "";
  for (const folder of gitTrustedFolders(opts)) {
    const parameter = `'${`safe.directory=${folder}`.replaceAll("'", "'\\''")}'`;
    if (!parameters.includes(parameter)) parameters = `${parameters} ${parameter}`.trim();
  }
  if (parameters) env.GIT_CONFIG_PARAMETERS = parameters;
}
