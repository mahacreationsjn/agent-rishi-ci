import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildAppContainerProfileName,
  buildWindowsAppContainerProbeScript,
  probeWindowsAppContainerCapability,
  validateWindowsSandboxRoot,
} from "../src/workspace/windows-sandbox";

describe("Track C — Windows-Native AppContainer Sandbox Prototype", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("generates sanitized deterministic AppContainer profile names", () => {
    expect(buildAppContainerProfileName("proj-123")).toBe("AgentRishi.Project.proj-123");
    expect(buildAppContainerProfileName("bad/name;rm -rf")).toBe(
      "AgentRishi.Project.bad_name_rm_-rf",
    );
  });

  it("blocks sibling and traversal escapes outside project workspace root", () => {
    const base = mkdtempSync(join(tmpdir(), "rishi-win-sb-"));
    dirs.push(base);
    const projectA = join(base, "project-a");
    const projectB = join(base, "project-b");
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    writeFileSync(join(projectB, ".env"), "SECRET=123\n");

    expect(validateWindowsSandboxRoot(projectA, projectA).resolvedRoot).toBeTruthy();
    expect(() => validateWindowsSandboxRoot(join(projectB, ".env"), projectA)).toThrow(
      /escapes project workspace/,
    );
    expect(() => validateWindowsSandboxRoot(join(projectA, "..", "project-b"), projectA)).toThrow(
      /escapes project workspace/,
    );
  });

  it("fails closed to app_guard_only on non-win32 or when AppContainer enforcement is unverified", async () => {
    const nonWin = await probeWindowsAppContainerCapability({ platform: "linux" });
    expect(nonWin.isolationLevel).toBe("app_guard_only");
    expect(nonWin.status).toBe("degraded");

    const disabledWin = await probeWindowsAppContainerCapability({
      platform: "win32",
      experimental: false,
    });
    expect(disabledWin.isolationLevel).toBe("app_guard_only");
    expect(disabledWin.status).toBe("degraded");

    const failedProbe = await probeWindowsAppContainerCapability({
      platform: "win32",
      experimental: true,
      probeDir: "C:\\workspaces\\p1",
      forbiddenFile: "C:\\Users\\QR-DEV\\.ssh\\id_ed25519",
      exec: async () => ({ code: 21, stdout: "", stderr: "DeriveAppContainerSid failed" }),
    });
    expect(failedProbe.isolationLevel).toBe("app_guard_only");
    expect(failedProbe.status).toBe("degraded");
    expect(failedProbe.reason).toContain("DeriveAppContainerSid failed");
  });

  it("reports os_sandbox only when live win32 AppContainer enforcement succeeds", async () => {
    const okProbe = await probeWindowsAppContainerCapability({
      platform: "win32",
      experimental: true,
      probeDir: "C:\\workspaces\\p1",
      forbiddenFile: "C:\\Users\\QR-DEV\\.ssh\\id_ed25519",
      networkMode: "isolated",
      exec: async () => ({ code: 0, stdout: "WIN_APPCONTAINER_ENFORCED_OK\n", stderr: "" }),
    });
    expect(okProbe.status).toBe("supported");
    expect(okProbe.isolationLevel).toBe("os_sandbox");
    expect(okProbe.mechanism).toBe("windows_appcontainer");
    expect(okProbe.network?.mode).toBe("isolated");
    expect(okProbe.process?.level).toBe("shared_host");
  });

  it("generates PowerShell Win32 P/Invoke AppContainer probe script", () => {
    const script = buildWindowsAppContainerProbeScript(
      "AgentRishi.Project.demo",
      "C:\\ws\\demo",
      "C:\\ws\\other\\.env",
    );
    expect(script).toContain("DeriveAppContainerSidFromAppContainerName");
    expect(script).toContain("CreateAppContainerProfile");
    expect(script).toContain("AgentRishi.Project.demo");
  });
});
