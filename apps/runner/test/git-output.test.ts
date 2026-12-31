import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { git } from "../src/git/exec";
import { makeRepo, removeDir, sh } from "./helpers";

let repo: string;
beforeEach(() => {
  repo = makeRepo({ "a.txt": "a\n" });
});
afterEach(() => removeDir(repo));

it("stops a git whose output is more than the runner can hold, and takes one that fits", async () => {
  writeFileSync(join(repo, "big.txt"), "0123456789\n".repeat(200_000));
  sh(repo, "add", "big.txt");
  await expect(git(repo, ["diff", "--cached"], { maxBytes: 100_000 })).rejects.toMatchObject({
    code: "git_output_too_large",
  });
  const { stdout } = await git(repo, ["diff", "--cached"]);
  expect(stdout.length).toBeGreaterThan(2_000_000);
});

it("includes stdout in git_failed when stderr is empty", async () => {
  // `git diff --exit-code` exits 1 with the diff on stdout and nothing on stderr.
  writeFileSync(join(repo, "a.txt"), "changed-stdout-line\n");
  await expect(git(repo, ["diff", "--exit-code"])).rejects.toMatchObject({
    code: "git_failed",
    message: expect.stringContaining("+changed-stdout-line"),
  });
});
