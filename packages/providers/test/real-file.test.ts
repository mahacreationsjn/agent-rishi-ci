import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyRealFile, readRealFile } from "../src";

/** A checked path is read safely: what an agent swaps in after the check is never read. */
let dir: string;
let file: string;

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-rishi-real-file-")));
  mkdirSync(join(dir, "wt", "a"), { recursive: true });
  mkdirSync(join(dir, "outside"));
  file = join(dir, "wt", "a", "data.txt");
  writeFileSync(file, "ours");
  writeFileSync(join(dir, "outside", "data.txt"), "secret");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("reading a checked file", () => {
  it("reads and copies a plain file", async () => {
    expect(readRealFile(file, 100).toString()).toBe("ours");
    await copyRealFile(file, join(dir, "copy.txt"), 100);
    await expect(copyRealFile(file, join(dir, "more.txt"), 2)).rejects.toThrow(/too large/);
    expect(readFileSync(join(dir, "copy.txt"), "utf8")).toBe("ours");
    writeFileSync(file, "");
    expect(readRealFile(file, 100)).toHaveLength(0);
  });

  it("refuses a folder above it swapped for a link", async () => {
    renameSync(join(dir, "wt", "a"), join(dir, "wt", "b"));
    symlinkSync(join(dir, "outside"), join(dir, "wt", "a"), "junction");
    expect(() => readRealFile(file, 100)).toThrow(/changed/);
    await expect(copyRealFile(file, join(dir, "copy.txt"), 100)).rejects.toThrow(/changed/);
  });

  it.skipIf(process.platform === "win32")("refuses the file swapped for a link", () => {
    rmSync(file);
    symlinkSync(join(dir, "outside", "data.txt"), file);
    expect(() => readRealFile(file, 100)).toThrow(/changed/);
  });

  it("refuses a folder and a file over the limit", () => {
    expect(() => readRealFile(join(dir, "wt"), 100)).toThrow();
    expect(() => readRealFile(file, 3)).toThrow(/too large/);
  });
});
