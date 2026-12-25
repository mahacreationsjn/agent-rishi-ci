import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeTree } from "../../server/test/support/remove-tree";

/** Called after a folder was listed and before anything in it is deleted. */
let listed: ((names: string[]) => void) | undefined;
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    readdir: async (...args: Parameters<typeof fs.readdir>) => {
      const entries = (await fs.readdir(...args)) as unknown as { name: string }[];
      listed?.(entries.map((e) => e.name));
      return entries;
    },
  };
});

const { deleteTree, removeInside } = await import("../src/workspace/delete-tree");

let dir: string;
let root: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-delete-"));
  root = join(dir, "tree");
  mkdirSync(join(root, "a", "b"), { recursive: true });
  writeFileSync(join(root, ".git"), "gitdir: x");
  writeFileSync(join(root, "a", "keep"), "in the tree");
  writeFileSync(join(root, "a", "b", "deep"), "in the tree");
});
afterEach(async () => {
  listed = undefined;
  await removeTree(dir);
});

describe("deleteTree", () => {
  it("deletes everything in the folder and nothing a link points at", async () => {
    const outside = join(dir, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep"), "outside");
    symlinkSync(outside, join(root, "a", "link"), "junction");
    await deleteTree(root);
    expect(existsSync(root)).toBe(false);
    expect(existsSync(join(outside, "keep"))).toBe(true);
  });

  it("deletes a very deep tree with few folders open at a time", async () => {
    if (process.platform === "win32") {
      mkdirSync(join(root, ...Array(110).fill("d")), { recursive: true });
    } else {
      // Longer than a path may be, so it is made from inside.
      const back = process.cwd();
      try {
        process.chdir(root);
        for (let i = 0; i < 3000; i++) {
          mkdirSync("d".repeat(200));
          process.chdir("d".repeat(200));
        }
        writeFileSync("file", "x");
      } finally {
        process.chdir(back);
      }
    }
    await deleteTree(root);
    expect(existsSync(root)).toBe(false);
  }, 60_000);

  it("deletes one file in a folder, but never through a link", async () => {
    const outside = join(dir, "outside");
    mkdirSync(join(outside, "in"), { recursive: true });
    writeFileSync(join(outside, "in", "keep"), "outside");
    symlinkSync(outside, join(root, "link"), "junction");
    await expect(removeInside(root, "link/in/keep")).resolves.toBe(false);
    await expect(removeInside(root, "../outside/in/keep")).resolves.toBe(false);
    expect(existsSync(join(outside, "in", "keep"))).toBe(true);
    await expect(removeInside(root, "a/b/deep")).resolves.toBe(true);
    expect(existsSync(join(root, "a", "b", "deep"))).toBe(false);
    await expect(removeInside(root, "a/none/deep")).resolves.toBe(true);
    await expect(removeInside(root, "link")).resolves.toBe(true);
    expect(existsSync(join(outside, "in", "keep"))).toBe(true);
  });

  it("does nothing for a folder that isn't there", async () => {
    await expect(deleteTree(join(dir, "none"))).resolves.toBeUndefined();
  });

  it.runIf(process.platform === "linux")(
    "stays in the folder it opened when a link takes its place meanwhile",
    async () => {
      const outside = join(dir, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "keep"), "outside");
      listed = (names) => {
        if (!names.includes("keep")) return;
        listed = undefined;
        renameSync(join(root, "a"), join(dir, "moved"));
        symlinkSync(outside, join(root, "a"));
      };
      const error = await deleteTree(root).catch((e: Error) => e);
      expect(existsSync(join(outside, "keep"))).toBe(true);
      expect(error).toBeUndefined();
      expect(existsSync(root)).toBe(false);
    },
  );

  it.runIf(process.platform === "linux" && process.getuid?.() !== 0)(
    "names the file it could not delete by its place in the worktree",
    async () => {
      const { chmodSync } = await import("node:fs");
      chmodSync(join(root, "a", "b"), 0o555);
      const error = await deleteTree(root).catch((e: Error) => e);
      chmodSync(join(root, "a", "b"), 0o755);
      expect(String(error)).toContain(join("a", "b", "deep"));
      expect(String(error)).not.toContain("/proc/");
      expect(basename(root)).toBe("tree");
    },
    20_000,
  );
});
