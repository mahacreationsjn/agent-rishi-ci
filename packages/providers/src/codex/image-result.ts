import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageInfo } from "../image/image-file";

/** The start of the folder's name where images Codex didn't save itself are written. */
export const CODEX_IMAGE_DIR = join(tmpdir(), "agent-rishi-generated-images-");

let ownDir: string | undefined;

/**
 * This process's folder for them: new, with a name nobody can guess and open to this user only,
 * so nobody else on the computer can read the images or leave a link in a file's place.
 */
function imageDir(): string {
  if (!ownDir || !existsSync(ownDir)) ownDir = mkdtempSync(CODEX_IMAGE_DIR);
  return ownDir;
}

const EXTENSION = { png: ".png", jpeg: ".jpg", webp: ".webp", gif: ".gif" } as const;

/** A generated image written to disk, or why it could not be. */
export type SavedImageResult = { path: string } | { error: string };

/**
 * Write a Codex image generation's base64 `result` to `dir` when Codex reported no
 * `savedPath`, so the transcript can point at a file instead of carrying the bytes. The name
 * follows the item id and the extension the actual bytes, so writing the same item again
 * replaces the file instead of adding another.
 */
export function saveImageResult(itemId: string, base64: string, dir?: string): SavedImageResult {
  const bytes = Buffer.from(base64, "base64");
  const meta = imageInfo(bytes);
  if (!meta) return { error: "Codex returned data that is not an image" };
  const name = `${itemId.replace(/[^\w.-]/g, "_").slice(0, 120) || "image"}${EXTENSION[meta.format]}`;
  try {
    if (dir) mkdirSync(dir, { recursive: true });
    const path = join(dir ?? imageDir(), name);
    // Replaced, never written through a link under that name.
    rmSync(path, { force: true });
    writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
    return { path };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { error: `Could not save the generated image: ${message}` };
  }
}
