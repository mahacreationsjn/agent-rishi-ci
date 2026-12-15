import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { osSandboxProblem } from "@agent-rishi/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProcessSupervisor } from "../src/process/supervisor";
import { assertSandbox } from "../src/sandbox-gate";
import { CheckRunner } from "../src/workspace/checks";
import { runSetup } from "../src/workspace/setup";

const works = process.platform === "linux" && osSandboxProblem() === null;
const sandbox = { hide: [] };

let dir: string;
let home: string;
let cwd: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-rishi-gate-")));
  home = join(dir, "home");
  cwd = join(home, "wt", "s1");
  mkdirSync(cwd, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(!works)("project commands in the OS sandbox", () => {
  const script = () => `echo x > ok; echo x > '${home}/leak' || echo DENIED; echo "ci=$CI"; exit 3`;

  it("runs a check in it, with its output, exit code and environment", async () => {
    const checks = new CheckRunner(new ProcessSupervisor(), {}, home);
    const result = await checks.run({
      name: "check.run",
      sessionId: "s1",
      cwd,
      command: script(),
      timeoutMs: 30_000,
      sandbox,
    });
    expect(result.exitCode).toBe(3);
    expect(result.output).toContain("DENIED");
    expect(result.output).toContain("ci=true");
    expect(existsSync(join(cwd, "ok"))).toBe(true);
    expect(existsSync(join(home, "leak"))).toBe(false);
  });

  it("stops a cancelled check and everything it started", async () => {
    const supervisor = new ProcessSupervisor();
    const checks = new CheckRunner(supervisor, {}, home);
    const running = checks.run({
      name: "check.run",
      sessionId: "s1",
      cwd,
      command: "(while true; do echo tick >> ticks; sleep 0.05; done) & touch up; wait",
      timeoutMs: 30_000,
      sandbox,
    });
    while (!existsSync(join(cwd, "up"))) await new Promise((r) => setTimeout(r, 20));
    checks.cancel("s1");
    expect(await running).toMatchObject({ cancelled: true });
    rmSync(join(cwd, "ticks"), { force: true });
    await new Promise((r) => setTimeout(r, 300));
    expect(existsSync(join(cwd, "ticks"))).toBe(false);
  });

  it("runs setup commands in it", async () => {
    const steps = await runSetup({
      sessionId: "s1",
      cwd,
      commands: [script()],
      supervisor: new ProcessSupervisor(),
      emit: () => {},
      sandbox: { cwd, agentRishiHome: home, hide: [] },
    });
    expect(steps[0]).toMatchObject({ exitCode: 3 });
    expect(steps[0]?.outputTail).toContain("DENIED");
    expect(existsSync(join(home, "leak"))).toBe(false);
  });
});

describe("assertSandbox", () => {
  const able = { id: "claude" as const, capabilities: () => ({ osSandbox: true }) as never };
  const unable = { id: "antigravity" as const, capabilities: () => ({}) as never };

  it("lets work through that asks for no sandbox", () => {
    expect(() => assertSandbox(undefined, unable, () => "broken")).not.toThrow();
  });

  it("refuses work it can't sandbox instead of running it without one", () => {
    expect(() => assertSandbox(sandbox, able, () => null)).not.toThrow();
    expect(() => assertSandbox(sandbox, undefined, () => "Bubblewrap isn't installed")).toThrow(
      expect.objectContaining({
        code: "sandbox_unavailable",
        message: expect.stringContaining("Bubblewrap isn't installed"),
      }),
    );
  });

  it("refuses a provider that can't work in one", () => {
    expect(() => assertSandbox(sandbox, unable, () => null)).toThrow(
      expect.objectContaining({ code: "sandbox_unsupported" }),
    );
  });
});
