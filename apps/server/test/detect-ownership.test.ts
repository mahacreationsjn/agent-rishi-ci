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

  it.each(["rev-parse", "remote"])(
    "never takes a `git %s` that didn't answer in time for a folder without git or a remote",
    async (slow) => {
      const limits: number[] = [];
      const detected = detectProject(async (_command, args, opts) => {
        limits.push(opts?.timeoutMs ?? 0);
        const timedOut = args.includes(slow);
        const stdout = args.includes("rev-parse") ? process.cwd() : "main";
        return {
          code: timedOut ? null : 0,
          stdout: timedOut ? "" : stdout,
          stderr: "",
          notFound: false,
          timedOut,
          path: null,
        };
      }, process.cwd());
      await expect(detected).rejects.toMatchObject({ status: 503, code: "git_timeout" });
      // The first call into a WSL folder has taken 11 seconds.
      expect(Math.min(...limits)).toBeGreaterThanOrEqual(60_000);
    },
  );
});
