import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { resolveRunnerStartLaunch } from "../src/runner-start";

const cleanup: Array<() => void> = [];
// A CLI the runner asked something may hold its folder for a while on Windows.
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
}, 60_000);

describe("runner-start CLI launch resolution & cwd independence", () => {
  it("resolves tsx fallback relative to package location, independent of caller cwd", () => {
    const launch = resolveRunnerStartLaunch({
      home: "/tmp/test-home",
      backend: "wsl",
      preferSource: true,
    });
    expect(launch.mode).toBe("tsx-fallback");
    expect(launch.args[0]).toBe("--import");
    expect(launch.args[1]).toMatch(/^file:\/\//);
    expect(launch.args[1]).toContain("tsx");
    expect(launch.args[2]).toMatch(/runner\.ts$/);
    expect(launch.cwd).toBe(dirname(launch.args[2] ?? ""));
  });

  it("prefers bundled runner.js when present", () => {
    const fakePkg = mkdtempSync(join(tmpdir(), "agent-rishi-cli-pkg-"));
    cleanup.push(() => rmSync(fakePkg, { recursive: true, force: true }));
    writeFileSync(join(fakePkg, "runner.js"), "// built");
    writeFileSync(join(fakePkg, "main.js"), "// main");

    const launch = resolveRunnerStartLaunch({
      home: "/tmp/test-home",
      moduleUrl: pathToFileURL(join(fakePkg, "main.js")).href,
    });
    expect(launch.mode).toBe("bundled");
    expect(launch.args[0]).toBe(join(fakePkg, "runner.js"));
    expect(launch.cwd).toBe(fakePkg);
  });

  it("starts runner from a different cwd (/tmp), verifies runner-status, and stops cleanly", () => {
    const home = mkdtempSync(join(tmpdir(), "agent-rishi-cli-start-"));
    // Windows frees a killed runner's files a moment later.
    cleanup.push(() =>
      rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }),
    );

    const mainTs = join(import.meta.dirname, "../src/main.ts");
    const tsxBin = resolveRunnerStartLaunch({ home, preferSource: true }).args[1] ?? "tsx";

    // Run runner-start from tmpdir() (outside repo root) so cwd != repo root.
    const startOut = execFileSync(
      process.execPath,
      ["--import", tsxBin, mainTs, "runner-start", "--home", home],
      { cwd: tmpdir(), encoding: "utf8" },
    );
    // stdout must stay clean; diagnostics go to stderr.
    expect(startOut.trim()).toBe("");

    const statusOut = execFileSync(
      process.execPath,
      ["--import", tsxBin, mainTs, "runner-status", "--home", home],
      { cwd: tmpdir(), encoding: "utf8" },
    );
    const parsed = JSON.parse(statusOut.trim()) as { status: string; pid: number };
    expect(parsed.status).toBe("running");
    expect(parsed.pid).toBeGreaterThan(0);

    // Cleanly terminate the started runner process and verify runner-status reconciles.
    try {
      process.kill(parsed.pid, "SIGTERM");
    } catch {
      // Already exited
    }

    // Give process a moment to exit.
    const deadline = Date.now() + 10_000;
    let afterStatus = "running";
    while (Date.now() < deadline) {
      try {
        execFileSync(
          process.execPath,
          ["--import", tsxBin, mainTs, "runner-status", "--home", home],
          { cwd: tmpdir(), encoding: "utf8" },
        );
      } catch (err) {
        const out = (err as { stdout?: Buffer | string }).stdout?.toString() ?? "{}";
        afterStatus = (JSON.parse(out.trim()) as { status?: string }).status ?? "unknown";
        break;
      }
    }
    expect(["stale", "stopped"]).toContain(afterStatus);
  }, 40_000);
});
