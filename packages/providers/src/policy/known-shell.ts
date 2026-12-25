import path from "node:path";
import type { ShellDialect } from "./shell";

const POSIX = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "busybox"]);

/**
 * How the shell an agent CLI runs commands in reads them, when its environment says so: off
 * Windows it is the user's, unless that isn't a POSIX one (fish, nushell). Otherwise undefined, and
 * a command is judged in every reading.
 */
export function knownShell(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): ShellDialect | undefined {
  if (platform === "win32") return undefined;
  return !env.SHELL || POSIX.has(path.posix.basename(env.SHELL)) ? "posix" : undefined;
}
