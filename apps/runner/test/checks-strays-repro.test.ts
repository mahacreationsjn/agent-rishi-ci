import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { isAlive } from "../src/process/tree";

/**
 * Reproduces issue #177 bug #1 (`apps/runner/test/checks-strays.test.ts`,
 * "kills the whole tree on Stop and frees the session's slot"):
 *
 * `background()` writes its pid with non-atomic `fs.writeFileSync()`, which creates an empty
 * file before writing the digits. `pidIn()` checks only `existsSync(pidFile)` and immediately
 * returns `Number(readFileSync(pidFile, "utf8"))`. When `pidIn()` reads the file between
 * `open(O_CREAT | O_TRUNC)` and `write()`, `Number("")` evaluates to `0`.
 *
 * `isAlive(0)` then calls `process.kill(0, 0)`, which checks the caller's own process group
 * instead of a process, so it succeeds on both Linux and Windows; on Linux `/proc/0/stat`
 * throws ENOENT (ignored), so `isAlive(0)` returns `true` forever. `gone(0, 20_000)` returns
 * `false` even though the check ended as cancelled and the real background process was killed.
 */

const dir = mkdtempSync(join(tmpdir(), "agent-rishi-177-repro-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("issue #177: checks-strays pidIn empty-file race and isAlive(0)", () => {
  it("does not report pid 0 (from an empty pid file mid-write) as alive", () => {
    const pidFile = join(dir, "stop.pid");
    // Exact file state observed between open(O_CREAT|O_TRUNC) and write() in fs.writeFileSync.
    writeFileSync(pidFile, "");
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(pid).toBe(0);
    // Must not treat pid 0 (caller's process group in kill(0, 0)) as a living process.
    expect(isAlive(pid)).toBe(false);
    expect(isAlive(-1)).toBe(false);
    expect(isAlive(Number.NaN)).toBe(false);
    expect(isAlive(process.pid)).toBe(true);
  });
});
