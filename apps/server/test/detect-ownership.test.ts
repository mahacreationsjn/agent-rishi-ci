import { describe, expect, it } from "vitest";
import { detectProject } from "../src/services/projects/detect";

describe("detectProject", () => {
  it("leaves git's ownership check on, so another user's .git is never the project", async () => {
    const seen: string[][] = [];
    await detectProject(async (_command, args) => {
      seen.push(args);
      const stderr = "fatal: detected dubious ownership";
      return { code: 128, stdout: "", stderr, notFound: false, timedOut: false, path: null };
    }, process.cwd());
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.flat()).not.toContain("safe.directory=*");
  });
});
