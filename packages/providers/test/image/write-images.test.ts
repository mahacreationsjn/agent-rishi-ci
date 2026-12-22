import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { saveImageResult } from "../../src/codex/image-result";
import { writeImages } from "../../src/image/image-file";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-write-images-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("writing generated images", () => {
  it("replaces an image and leaves nothing else behind", async () => {
    const [first] = await writeImages("openai", [PNG], dir, "cat");
    writeFileSync(first as string, "old");
    await writeImages("openai", [PNG], dir, "cat");
    expect(readFileSync(first as string).equals(PNG)).toBe(true);
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it.skipIf(process.platform === "win32")("never writes through a link", async () => {
    const outside = join(dir, "outside.txt");
    writeFileSync(outside, "keep");
    const [file] = await writeImages("openai", [PNG], join(dir, "out"), "cat");
    rmSync(file as string);
    symlinkSync(outside, file as string);
    await writeImages("openai", [PNG], join(dir, "out"), "cat");
    symlinkSync(outside, join(dir, "item.png"));
    expect(saveImageResult("item", PNG.toString("base64"), dir)).toEqual({
      path: join(dir, "item.png"),
    });
    expect(readFileSync(outside, "utf8")).toBe("keep");
  });
});
