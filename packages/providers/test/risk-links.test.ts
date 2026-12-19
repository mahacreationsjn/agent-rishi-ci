import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { classifyWrite, type RiskContext } from "../src/policy/risk";

describe.skipIf(process.platform === "win32")("a link in the worktree", () => {
  it("is judged by what it points at", () => {
    const base = mkdtempSync(join(tmpdir(), "agent-rishi-links-"));
    const repo = join(base, "repo");
    const outside = join(base, "outside");
    mkdirSync(repo);
    mkdirSync(outside);
    writeFileSync(join(outside, "rc"), "");
    symlinkSync(join(outside, "rc"), join(repo, "out"));
    symlinkSync(outside, join(repo, "dir"));
    const ctx: RiskContext = {
      cwd: repo,
      platform: process.platform,
      home: "/nowhere",
      tempRoots: [],
    };
    expect(classifyWrite(join(repo, "plain.txt"), ctx)).toEqual({ risky: false });
    for (const target of ["out", "dir/new.txt", join(repo, "dir", "rc")]) {
      expect(classifyWrite(target, ctx), target).toMatchObject({ risky: true });
    }
  });
});
