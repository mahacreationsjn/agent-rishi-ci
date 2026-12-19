import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scratchFolder } from "../src/util/scratch-folder";

let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "agent-rishi-scratch-test-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

describe("the folder CLIs are probed in", () => {
  it("is in Agent Rishi's own data folder, only for its user", () => {
    vi.stubEnv("AGENT_RISHI_HOME", base);
    const dir = scratchFolder();
    expect(dir).toBe(join(base, "scratch"));
    expect(scratchFolder()).toBe(dir);
    if (process.platform !== "win32") expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("is never one that another user of the temp folder could have made first", () => {
    vi.stubEnv("AGENT_RISHI_HOME", "");
    for (const name of ["agent-rishi-agy-probe", "agent-rishi-gemini-probe"])
      mkdirSync(join(tmpdir(), name), { recursive: true });
    const dir = scratchFolder();
    expect(dirname(dir)).toBe(tmpdir());
    expect(dir).toMatch(/agent-rishi-scratch-\w{6}$/);
    if (process.platform !== "win32") expect(statSync(dir).mode & 0o777).toBe(0o700);
  });
});
