import { spawn } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { windowsTool } from "@agent-rishi/providers";

/**
 * The page the browser opens: it goes on to `url`. A launch URL carries the install token, and a
 * program's arguments can be read by every user of the computer, so the browser is given this
 * file, only the user's own, in Agent Rishi's home, and never the token. The server deletes it once
 * a browser came in with it.
 */
export function launchPage(home: string, url: string): string {
  const file = join(home, "launch.html");
  const target = JSON.stringify(url).replace(/</g, "\\u003c");
  writeFileSync(
    file,
    `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Agent Rishi</title><script>location.replace(${target})</script>`,
    { mode: 0o600 },
  );
  if (process.platform !== "win32") chmodSync(file, 0o600);
  return pathToFileURL(file).href;
}

/** Open Agent Rishi in the default browser without a shell (no quoting pitfalls). */
export function openBrowser(url: string, home: string): void {
  const page = url.includes("token=") ? launchPage(home, url) : url;
  const [command, args]: [string, string[]] =
    process.platform === "win32"
      ? [windowsTool("rundll32.exe"), ["url.dll,FileProtocolHandler", page]]
      : process.platform === "darwin"
        ? ["open", [page]]
        : ["xdg-open", [page]];
  // From Agent Rishi's own folder: nothing in the current one, a project's, is run or loaded.
  const child = spawn(command, args, {
    cwd: home,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", () => console.log(`Open ${url} in your browser.`));
  child.unref();
}
