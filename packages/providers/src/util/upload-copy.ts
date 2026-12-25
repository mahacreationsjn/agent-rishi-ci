import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { copyRealFile } from "./real-file";
import { WorkspaceFsError } from "./workspace-guard";

/** Copies of uploaded files, under Agent Rishi's data folder, and how long they are kept. */
const UPLOADS_DIR = "uploads";
const UPLOADS_KEPT_MS = 24 * 60 * 60_000;
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
const MAX_KEPT_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * A copy of `real` (a checked real path) under its own name in Agent Rishi's data folder, for a
 * browser that opens the file by path later: the agent can change the original by then, but not
 * the copy. A page can read a chosen file for as long as it is open, so copies stay for a day and
 * are removed by a later upload. A file over `MAX_UPLOAD_BYTES` is refused, and so is one more once
 * the copies kept together reach `MAX_KEPT_BYTES`.
 */
export async function uploadCopy(
  real: string,
  home: string,
  now = Date.now(),
  limits: { file: number; kept: number } = { file: MAX_UPLOAD_BYTES, kept: MAX_KEPT_BYTES },
): Promise<string> {
  const root = join(home, UPLOADS_DIR);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  let kept = 0;
  for (const name of readdirSync(root)) {
    const old = join(root, name);
    const at = statSync(old, { throwIfNoEntry: false })?.mtimeMs;
    if (at === undefined) continue;
    if (now - at < UPLOADS_KEPT_MS) {
      kept += sizeOf(old);
      continue;
    }
    try {
      rmSync(old, { recursive: true, force: true });
    } catch {
      // Still open in a browser; the next upload tries again.
    }
  }
  const size = statSync(real).size;
  if (size > limits.file || kept + size > limits.kept) {
    throw new WorkspaceFsError(
      "too_large",
      size > limits.file
        ? `${basename(real)} is larger than ${Math.floor(limits.file / 1024 / 1024)} MB`
        : "Too much was uploaded within a day. Older copies are removed after 24 hours.",
    );
  }
  const dir = join(root, randomUUID());
  mkdirSync(dir, { mode: 0o700 });
  const copy = join(dir, basename(real));
  try {
    await copyRealFile(real, copy, limits.file);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return copy;
}

/** The bytes in one upload's folder. */
function sizeOf(dir: string): number {
  let bytes = 0;
  try {
    for (const name of readdirSync(dir)) bytes += statSync(join(dir, name)).size;
  } catch {
    // Removed meanwhile.
  }
  return bytes;
}
