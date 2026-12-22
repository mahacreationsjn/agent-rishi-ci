import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isInsideRealPath } from "../src/util/workspace-guard";

describe("isInsideRealPath", () => {
  it("tells folders apart that differ only in case", () => {
    const root = join(process.cwd(), "Proj");
    expect(isInsideRealPath(root, root)).toBe(true);
    expect(isInsideRealPath(root, join(root, "a", "b.txt"))).toBe(true);
    expect(isInsideRealPath(root, join(process.cwd(), "proj", "secret"))).toBe(false);
    expect(isInsideRealPath(root, join(process.cwd(), "Project", "x"))).toBe(false);
  });
});
