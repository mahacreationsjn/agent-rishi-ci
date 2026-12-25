import path from "node:path";

/**
 * The full path of a program that comes with Windows, such as `taskkill.exe` or
 * `WindowsPowerShell/v1.0/powershell.exe`. By its name alone, Windows looks in the current folder
 * first, which may be a project's.
 */
export function windowsTool(name: string): string {
  const root = process.env.SystemRoot || "C:\\Windows";
  return path.win32.join(root, "System32", ...name.split("/"));
}

/** Windows PowerShell, which every Windows has. */
export const windowsPowerShell = () => windowsTool("WindowsPowerShell/v1.0/powershell.exe");
