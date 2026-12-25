import { statSync } from "node:fs";
import { posix, win32 } from "node:path";

/**
 * The full path of a program on PATH. Started by its bare name, Windows would look in the app's
 * working folder first, which may be a project's; a relative folder on PATH is skipped for the same
 * reason.
 */
export function findProgram(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const windows = platform === "win32";
  const path = windows ? win32 : posix;
  const key = Object.keys(env).find((k) => (windows ? k.toUpperCase() === "PATH" : k === "PATH"));
  const folders = (key ? (env[key] ?? "") : "").split(path.delimiter);
  // Where Windows has its own OpenSSH, also with the minimal PATH of an app started from a menu.
  if (windows) folders.push(win32.join(env.SystemRoot || "C:\\Windows", "System32", "OpenSSH"));
  for (const entry of folders) {
    const folder = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!path.isAbsolute(folder)) continue;
    const file = path.join(folder, windows ? `${name}.exe` : name);
    if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
  }
  return null;
}
