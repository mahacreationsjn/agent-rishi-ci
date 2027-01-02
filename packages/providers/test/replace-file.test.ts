import * as fs from "node:fs";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileDurably } from "../src/util/durable-file";
import { createPending } from "../src/util/pending-file";

const real = vi.hoisted(() => ({}) as { renameSync?: typeof fs.renameSync });

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  real.renameSync = actual.renameSync;
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

/** The rename fails this many times, as Windows does while another program has the file open. */
function heldFor(times: number, code = "EPERM"): void {
  let left = times;
  vi.mocked(fs.renameSync).mockImplementation((from, to) => {
    if (left-- > 0) throw Object.assign(new Error(`${code}: held`), { code });
    real.renameSync?.(from, to);
  });
}

describe("replacing a file another program has open for a moment", () => {
  const platform = process.platform;
  const on = (name: NodeJS.Platform) => Object.defineProperty(process, "platform", { value: name });
  let dir: string;
  let file: string;
  beforeEach(() => {
    // The real path: a folder is held by the one the disk has.
    dir = fs.realpathSync.native(mkdtempSync(join(tmpdir(), "agent-rishi-replace-")));
    file = join(dir, "notes.md");
    writeFileSync(file, "old");
  });
  afterEach(() => {
    on(platform);
    vi.mocked(fs.renameSync).mockReset();
    vi.mocked(fs.renameSync).mockImplementation((from, to) => real.renameSync?.(from, to));
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(["EPERM", "EACCES", "EBUSY"])("saves it once Windows lets go (%s)", (code) => {
    on("win32");
    heldFor(3, code);
    writeFileDurably(file, "new");
    expect(readFileSync(file, "utf8")).toBe("new");
    expect(readdirSync(dir)).toEqual(["notes.md"]);
  });

  it("does the same for a file saved into a held folder", () => {
    on("win32");
    heldFor(3);
    const pending = createPending(dir, dir, "notes.md");
    fs.writeSync(pending.fd, "new");
    pending.commit();
    expect(readFileSync(file, "utf8")).toBe("new");
    expect(readdirSync(dir)).toEqual(["notes.md"]);
  });

  it("gives up after about a second, keeping the old file", () => {
    on("win32");
    heldFor(Number.POSITIVE_INFINITY);
    // The pauses it asks for, not the clock: a busy machine makes the same wait much longer.
    const wait = vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
    try {
      expect(() => writeFileDurably(file, "new")).toThrow("EPERM");
      const paused = wait.mock.calls.reduce((sum, call) => sum + Number(call[3]), 0);
      expect(paused).toBeGreaterThanOrEqual(500);
      expect(paused).toBeLessThanOrEqual(1_500);
      expect(fs.renameSync).toHaveBeenCalledTimes(wait.mock.calls.length + 1);
    } finally {
      wait.mockRestore();
    }
    expect(readFileSync(file, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["notes.md"]);
  });

  it("doesn't try again for another failure, or where a held file can be replaced", () => {
    on("win32");
    heldFor(1, "ENOSPC");
    expect(() => writeFileDurably(file, "new")).toThrow("ENOSPC");
    on("linux");
    heldFor(1);
    expect(() => writeFileDurably(file, "new")).toThrow("EPERM");
    expect(readFileSync(file, "utf8")).toBe("old");
  });
});
