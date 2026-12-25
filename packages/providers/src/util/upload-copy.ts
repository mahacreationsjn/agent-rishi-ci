import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { copyRealFile } from "./real-file";

/** Copies of uploaded files, under Agent Rishi's data folder, and how long they are kept. */
const UPLOADS_DIR = "uploads";
const UPLOADS_KEPT_MS = 24 * 60 * 60_000;

/**
 * A copy of `real` (a checked real path) under its own name in Agent Rishi's data folder, for a
 * browser that opens the file by path later: the agent can change the original by then, but not
 * the copy. A page can read a chosen file for as long as it is open, so copies stay for a day and
 * are removed by a later upload.
 */
export function uploadCopy(real: string, home: string, now = Date.now()): string {
  const root = join(home, UPLOADS_DIR);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(root)) {
    const old = join(root, name);
    const at = statSync(old, { throwIfNoEntry: false })?.mtimeMs;
    if (at === undefined || now - at < UPLOADS_KEPT_MS) continue;
    try {
      rmSync(old, { recursive: true, force: true });
    } catch {
      // Still open in a browser; the next upload tries again.
    }
  }
  const dir = join(root, randomUUID());
  mkdirSync(dir, { mode: 0o700 });
  const copy = join(dir, basename(real));
  copyRealFile(real, copy);
  return copy;
}
