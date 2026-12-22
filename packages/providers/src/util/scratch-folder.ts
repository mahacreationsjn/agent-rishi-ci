import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

let temporary: string | undefined;

/**
 * An empty folder to start a CLI in when no project is meant: to probe it, list its models or ask
 * it one question. CLIs take settings from the folder they start in and the ones above it, so it
 * must be one no other user of this computer can write or make first, which the OS temp folder
 * (and a fixed name in it) isn't on Linux. The runner sets `AGENT_RISHI_HOME`, so it is in Agent
 * Rishi's data folder; without that, or when it can't be made, in a private temp folder.
 */
export function scratchFolder(): string {
  const home = process.env.AGENT_RISHI_HOME;
  if (home) {
    const dir = path.join(home, "scratch");
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      return dir;
    } catch {
      // A read-only data folder: the private temp folder does.
    }
  }
  if (!temporary) {
    const dir = mkdtempSync(path.join(tmpdir(), "agent-rishi-scratch-"));
    process.once("exit", () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // A CLI that is still closing holds it on Windows; an empty temp folder is harmless.
      }
    });
    temporary = dir;
  }
  return temporary;
}
