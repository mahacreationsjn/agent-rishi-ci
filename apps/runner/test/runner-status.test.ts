import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getRunnerStatus } from "../src/link/runner-status";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("runner-status CLI helper", () => {
  it("reports stopped when lockfile is missing", async () => {
    const home = mkdtempSync(join(tmpdir(), "agent-rishi-rs-"));
    cleanup.push(home);
    const report = await getRunnerStatus({ home });
    expect(report.status).toBe("stopped");
    expect(report.pid).toBeNull();
  });

  it("reports invalid when lockfile has malformed JSON or wrong schema", async () => {
    const home = mkdtempSync(join(tmpdir(), "agent-rishi-rs-inv-"));
    cleanup.push(home);
    mkdirSync(join(home, "runner"), { recursive: true });
    const lockFile = join(home, "runner", "runner.json");

    writeFileSync(lockFile, "{not-json");
    expect((await getRunnerStatus({ home })).status).toBe("invalid");

    writeFileSync(lockFile, JSON.stringify({ pid: "bad" }));
    expect((await getRunnerStatus({ home })).status).toBe("invalid");
  });

  it("reports stale when pid is dead or /health fails", async () => {
    const home = mkdtempSync(join(tmpdir(), "agent-rishi-rs-stale-"));
    cleanup.push(home);
    mkdirSync(join(home, "runner"), { recursive: true });
    writeFileSync(
      join(home, "runner", "runner.json"),
      JSON.stringify({
        version: "0.8.2",
        protocolVersion: 1,
        runnerId: "rn-1",
        pid: 999999,
        port: 49999,
        token: "secret-token-never-expose",
        startedAt: "2026-12-12T10:00:00.000Z",
      }),
    );

    const deadPid = await getRunnerStatus({ home, isPidAlive: () => false });
    expect(deadPid.status).toBe("stale");
    expect(JSON.stringify(deadPid)).not.toContain("secret-token-never-expose");

    const deadHealth = await getRunnerStatus({
      home,
      isPidAlive: () => true,
      probeHealth: async () => false,
    });
    expect(deadHealth.status).toBe("stale");
  });

  it("reports running when pid is alive and /health succeeds without leaking token", async () => {
    const home = mkdtempSync(join(tmpdir(), "agent-rishi-rs-ok-"));
    cleanup.push(home);
    mkdirSync(join(home, "runner"), { recursive: true });
    writeFileSync(
      join(home, "runner", "runner.json"),
      JSON.stringify({
        version: "0.8.2",
        protocolVersion: 1,
        runnerId: "rn-wsl-1",
        pid: 4242,
        port: 49123,
        token: "secret-token-never-expose",
        startedAt: "2026-12-12T10:00:00.000Z",
      }),
    );

    const running = await getRunnerStatus({
      home,
      isPidAlive: () => true,
      probeHealth: async () => true,
    });
    expect(running.status).toBe("running");
    expect(running.pid).toBe(4242);
    expect(running.port).toBe(49123);
    expect(running.runnerId).toBe("rn-wsl-1");
    expect(JSON.stringify(running)).not.toContain("secret-token-never-expose");
  });
});
