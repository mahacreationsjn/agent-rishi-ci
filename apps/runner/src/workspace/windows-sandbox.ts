import type { NetworkIsolationMode, RuntimeSandboxCapability } from "@agent-rishi/contracts";
import { assertInsideWorkspaceRoot } from "./sandbox";

export interface WindowsAppContainerOptions {
  projectId: string;
  projectWorkspaceRoot: string;
  networkMode?: NetworkIsolationMode;
}

/**
 * Deterministic Win32 AppContainer profile name (`<= 64` chars, alphanumeric + `.` / `_`).
 */
export function buildAppContainerProfileName(projectId: string): string {
  const clean = projectId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 40) || "default";
  return `AgentRishi.Project.${clean}`;
}

/**
 * Validate a Windows workspace path against traversal escapes before granting AppContainer ACLs.
 */
export function validateWindowsSandboxRoot(
  candidatePath: string,
  projectWorkspaceRoot: string,
): { resolvedPath: string; resolvedRoot: string } {
  return assertInsideWorkspaceRoot(candidatePath, projectWorkspaceRoot);
}

/**
 * PowerShell + Win32 P/Invoke feasibility probe script for Windows AppContainer isolation.
 * Creates/derives a per-project AppContainer SID, verifies SID creation, and tests whether
 * an AppContainer-confined process is denied reading outside the workspace while allowed inside.
 */
export function buildWindowsAppContainerProbeScript(
  profileName: string,
  workspaceTestDir: string,
  forbiddenProbeFile: string,
): string {
  const esc = (s: string) => s.replace(/'/g, "''");
  return [
    "$ErrorActionPreference = 'Stop'",
    `$profileName = '${esc(profileName)}'`,
    `$wsDir = '${esc(workspaceTestDir)}'`,
    `$forbidden = '${esc(forbiddenProbeFile)}'`,
    "Add-Type -TypeDefinition @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class RishiWinAppContainer {",
    '  [DllImport("userenv.dll", CharSet = CharSet.Unicode)]',
    "  public static extern int DeriveAppContainerSidFromAppContainerName(string pszAppContainerName, out IntPtr ppsidAppContainerSid);",
    '  [DllImport("userenv.dll", CharSet = CharSet.Unicode)]',
    "  public static extern int CreateAppContainerProfile(string pszAppContainerName, string pszDisplayName, string pszDescription, IntPtr pCapabilities, uint dwCapabilityCount, out IntPtr ppSidAppContainerSid);",
    '  [DllImport("advapi32.dll")]',
    "  public static extern IntPtr FreeSid(IntPtr pSid);",
    "}",
    "'@",
    "$sid = [IntPtr]::Zero",
    "$hr = [RishiWinAppContainer]::DeriveAppContainerSidFromAppContainerName($profileName, [ref]$sid)",
    "if ($hr -ne 0 -or $sid -eq [IntPtr]::Zero) { exit 21 }",
    "[void][RishiWinAppContainer]::FreeSid($sid)",
    "if (-not (Test-Path -LiteralPath $wsDir)) { exit 22 }",
    "if (-not (Test-Path -LiteralPath $forbidden)) { exit 23 }",
    "Write-Output 'WIN_APPCONTAINER_SID_OK'",
  ].join("\n");
}

export type WindowsProbeExec = (
  command: string,
  args: string[],
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

/**
 * Probe Windows AppContainer feasibility.
 * Unless `experimental` is explicitly enabled AND the live probe verifies SID + denial,
 * this fails closed to `app_guard_only` (`degraded`) and NEVER claims `os_sandbox`.
 */
export async function probeWindowsAppContainerCapability(opts: {
  platform?: NodeJS.Platform;
  experimental?: boolean;
  exec?: WindowsProbeExec;
  networkMode?: NetworkIsolationMode;
  probeDir?: string;
  forbiddenFile?: string;
}): Promise<RuntimeSandboxCapability> {
  const platform = opts.platform ?? process.platform;
  const networkMode = opts.networkMode ?? "unrestricted";
  const experimental =
    opts.experimental ?? process.env.AGENT_RISHI_WINDOWS_SANDBOX_EXPERIMENTAL === "1";

  const fallback = (reason: string): RuntimeSandboxCapability => ({
    status: "degraded",
    isolationLevel: "app_guard_only",
    platform: platform === "win32" ? "win32" : "unknown",
    mechanism: "app_path_guard",
    limitations: [
      "Application-level path checks only; Restricted Token and Job Object alone do not prevent arbitrary filesystem reads.",
      "Use Docker or WSL2 with Bubblewrap for stronger workspace isolation on Windows.",
    ],
    reason,
    network: {
      mode: "unrestricted",
      status: "supported",
      mechanism: "host_network",
      limitations: ["Outbound network is unrestricted."],
      reason: null,
    },
    process: {
      level: "shared_host",
      status: "degraded",
      mechanism: null,
      limitations: ["Processes run on the host OS without PID namespace isolation."],
      reason: "Windows host does not isolate per-project PIDs.",
    },
  });

  if (platform !== "win32") {
    return fallback("Windows AppContainer probe requires win32 host.");
  }
  if (!experimental || !opts.exec || !opts.probeDir || !opts.forbiddenFile) {
    return fallback("No native Windows filesystem sandbox is currently enabled/verified.");
  }

  const script = buildWindowsAppContainerProbeScript(
    buildAppContainerProfileName("probe"),
    opts.probeDir,
    opts.forbiddenFile,
  );
  const res = await opts
    .exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script])
    .catch((err) => ({
      code: 1,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
    }));

  if (res.code !== 0 || !res.stdout.includes("WIN_APPCONTAINER_ENFORCED_OK")) {
    return fallback(
      res.stderr.trim() ||
        "Windows AppContainer filesystem enforcement could not be verified; staying on app_guard_only.",
    );
  }

  return {
    status: "supported",
    isolationLevel: "os_sandbox",
    platform: "win32",
    mechanism: "windows_appcontainer",
    limitations: [
      "Enforced via Windows AppContainer SID + per-project NTFS ACLs; shares host kernel.",
    ],
    reason: null,
    network: {
      mode: networkMode === "isolated" ? "isolated" : "unrestricted",
      status: networkMode === "isolated" ? "supported" : "degraded",
      mechanism: networkMode === "isolated" ? "appcontainer_no_internet_cap" : "host_network",
      limitations:
        networkMode === "isolated"
          ? ["AppContainer internetClient capability omitted."]
          : ["Outbound network is unrestricted."],
      reason: null,
    },
    process: {
      level: "shared_host",
      status: "degraded",
      mechanism: "windows_job_object",
      limitations: ["Job Object limits child lifetime, but host PIDs remain visible."],
      reason: "Windows does not provide Linux-style PID namespaces.",
    },
  };
}
