import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { isInside } from "../src/util/paths";

describe("isInside", () => {
  const dir = resolve("work");

  it("is the folder itself and what is below it, never beside or above", () => {
    expect(isInside(dir, dir)).toBe(true);
    expect(isInside(dir, join(dir, "a", "b"))).toBe(true);
    expect(isInside(dir, join(dir, "..notes"))).toBe(true);
    expect(isInside(dir, `${dir}-2`)).toBe(false);
    expect(isInside(dir, resolve(dir, ".."))).toBe(false);
  });

  it.runIf(process.platform === "win32")("is never another drive or a network path", () => {
    const worktree = "C:\\Users\\dev\\.agent-rishi\\wt\\app\\1a2b3c4d";
    for (const elsewhere of [
      "D:\\src\\app",
      "\\\\wsl.localhost\\Ubuntu\\home\\dev\\src\\app",
      "//wsl$/Ubuntu/home/dev/src/app",
    ]) {
      expect(isInside(worktree, elsewhere)).toBe(false);
      expect(isInside(elsewhere, worktree)).toBe(false);
    }
  });
});
