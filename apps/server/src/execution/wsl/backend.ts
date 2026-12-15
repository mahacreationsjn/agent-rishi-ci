import { AGENT_RISHI_VERSION, type ExecutionTarget } from "@agent-rishi/contracts";
import { type ExecLinkConfig, execLink } from "../../runner/transport-exec";
import { type Exec, runTool } from "../../services/exec";
import { BackendError } from "../backend";
import {
  assertSafeRemoteToken,
  isVersionCompatible,
  type RemoteDetectResult,
  type RemoteTargetAdapter,
  runnerLinkArgs,
} from "../remote-adapter";

export interface WslDistroInfo {
  name: string;
  state: "Running" | "Stopped" | string;
  version: number;
  isDefault: boolean;
}

export interface WslBackendOptions {
  exec?: Exec;
  command?: string;
  platform?: NodeJS.Platform;
  serverVersion?: string;
  log?: (message: string) => void;
}

const QUICK_TIMEOUT_MS = 15_000;

/**
 * Parse `wsl.exe --list --verbose` output (handling UTF-16LE null bytes from Windows `wsl.exe`).
 */
export function parseWslListVerbose(raw: string): WslDistroInfo[] {
  const cleaned = raw
    .split("\0")
    .join("")
    .replace(/^\uFEFF/, "");
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  if (lines.length === 0) return [];

  const result: WslDistroInfo[] = [];
  for (const line of lines) {
    if (/^\s*NAME\s+STATE\s+VERSION/i.test(line)) continue;
    const isDefault = line.trimStart().startsWith("*");
    const normalized = line.replace(/^\s*\*\s*/, "").trim();
    const match = normalized.match(/^(.+?)\s+(\S+)\s+(\d+)\s*$/);
    if (!match?.[1] || !match[2] || !match[3]) continue;
    result.push({
      name: match[1].trim(),
      state: match[2].trim(),
      version: Number(match[3]),
      isDefault,
    });
  }
  return result;
}

function validateLinuxWorkspaceRoot(path: string): string {
  if (/^[a-zA-Z]:[\\/]/.test(path) || path.includes("\\")) {
    throw new BackendError(
      "WSL execution targets require Linux-native workspace paths (e.g. /home/user/workspaces)",
      "detect_failed",
    );
  }
  return assertSafeRemoteToken(path, "workspaceRoot");
}

/**
 * WSL2 Execution Target Adapter (`wsl.exe`).
 * Runs `agent-rishi runner-link` inside a local Windows Subsystem for Linux distribution
 * over `ExecLinkConfig` stdio without shell interpolation.
 */
export class WslBackend implements RemoteTargetAdapter {
  readonly kind = "wsl" as const;
  private readonly exec: Exec;
  private readonly command: string;
  private readonly platform: NodeJS.Platform;
  private readonly serverVersion: string;
  private readonly resolvedBinaries = new Map<string, string>();

  constructor(opts: WslBackendOptions = {}) {
    this.exec = opts.exec ?? runTool;
    this.command = opts.command ?? "wsl.exe";
    this.platform = opts.platform ?? process.platform;
    this.serverVersion = opts.serverVersion ?? AGENT_RISHI_VERSION;
  }

  private baseDistroArgs(target: ExecutionTarget): string[] {
    if (target.kind !== "wsl" || !target.wsl) {
      throw new BackendError("Target is not a WSL execution target", "detect_failed");
    }
    const distro = assertSafeRemoteToken(target.wsl.distro, "wsl.distro");
    const args = ["-d", distro];
    if (target.wsl.username) {
      args.push("--user", assertSafeRemoteToken(target.wsl.username, "wsl.username"));
    }
    return args;
  }

  private binaryCacheKey(target: ExecutionTarget): string {
    return `${target.id}:${target.wsl?.distro ?? ""}:${target.wsl?.username ?? ""}:${target.wsl?.runnerBinary ?? ""}`;
  }

  /**
   * Resolve the runner binary inside the WSL distro without relying on login-shell PATH.
   * Supports explicit absolute Linux paths and falls back to common user/system bin dirs.
   */
  async resolveRunnerBinary(
    target: ExecutionTarget,
  ): Promise<{ binary: string; version: string } | { error: string }> {
    if (target.kind !== "wsl" || !target.wsl) {
      return { error: "Target is not a WSL execution target" };
    }
    const configured = assertSafeRemoteToken(target.wsl.runnerBinary, "wsl.runnerBinary");
    const distroArgs = this.baseDistroArgs(target);

    const candidates: string[] = [configured];
    if (!configured.startsWith("/")) {
      const homeRes = await this.exec(this.command, [...distroArgs, "--", "printenv", "HOME"], {
        timeoutMs: QUICK_TIMEOUT_MS,
      }).catch(() => null);
      const linuxHome = homeRes?.code === 0 ? homeRes.stdout.trim() : "";
      if (linuxHome.startsWith("/") && !linuxHome.includes("..")) {
        candidates.push(`${linuxHome}/.local/bin/${configured}`);
        candidates.push(`${linuxHome}/.npm-global/bin/${configured}`);
      }
      candidates.push(`/usr/local/bin/${configured}`);
      candidates.push(`/usr/bin/${configured}`);
    }

    let lastErr = "";
    for (const candidate of candidates) {
      const safeBin = assertSafeRemoteToken(candidate, "wsl.runnerBinary");
      const res = await this.exec(this.command, [...distroArgs, "--", safeBin, "--version"], {
        timeoutMs: QUICK_TIMEOUT_MS,
      });
      if (res.code === 0) {
        const version = res.stdout.trim().split(/\s+/)[0] ?? "";
        this.resolvedBinaries.set(this.binaryCacheKey(target), safeBin);
        return { binary: safeBin, version };
      }
      lastErr = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
    }

    return {
      error: `Runner binary "${configured}" was not found or failed in WSL "${target.wsl.distro}" (checked: ${candidates.join(", ")}). Last error: ${lastErr}`,
    };
  }

  private runnerBinaryFor(target: ExecutionTarget): string {
    return (
      this.resolvedBinaries.get(this.binaryCacheKey(target)) ??
      assertSafeRemoteToken(target.wsl?.runnerBinary ?? "agent-rishi", "wsl.runnerBinary")
    );
  }

  async listDistros(): Promise<WslDistroInfo[]> {
    const res = await this.exec(this.command, ["--list", "--verbose"], {
      timeoutMs: QUICK_TIMEOUT_MS,
    });
    if (res.code !== 0) {
      const detail = (res.stderr || res.stdout).split("\0").join("").trim();
      throw new BackendError(detail || "wsl.exe --list --verbose failed", "detect_failed");
    }
    return parseWslListVerbose(res.stdout);
  }

  async detect(target: ExecutionTarget): Promise<RemoteDetectResult> {
    if (this.platform !== "win32") {
      return {
        available: false,
        code: "unsupported_platform",
        version: null,
        reason:
          "WSL execution targets are only available when the Agent Rishi Server runs on Windows.",
        fix: "Run the Agent Rishi Server on Windows or choose a Local/Docker/SSH target.",
        capability: {
          status: "unsupported",
          isolationLevel: "unsupported",
          platform:
            this.platform === "linux" || this.platform === "darwin" ? this.platform : "unknown",
          mechanism: null,
          limitations: ["WSL is not available on non-Windows server hosts."],
          reason: "Server host is not Windows.",
        },
      };
    }

    if (target.kind !== "wsl" || !target.wsl) {
      return {
        available: false,
        code: "invalid_config",
        version: null,
        reason: "Missing WSL configuration on target.",
        fix: "Configure a WSL distribution on the target.",
        capability: {
          status: "unsupported",
          isolationLevel: "unsupported",
          platform: "linux",
          mechanism: null,
          limitations: ["Invalid WSL target configuration."],
          reason: "Missing WSL configuration.",
        },
      };
    }

    try {
      validateLinuxWorkspaceRoot(target.workspaceRoot);
    } catch (err) {
      const reason = err instanceof Error ? err.message : "Invalid workspaceRoot";
      return {
        available: false,
        code: "invalid_config",
        version: null,
        reason,
        fix: "Set workspaceRoot to a Linux-native path such as /home/<user>/workspaces.",
        capability: {
          status: "unsupported",
          isolationLevel: "unsupported",
          platform: "linux",
          mechanism: null,
          limitations: [reason],
          reason,
        },
      };
    }

    let distros: WslDistroInfo[];
    try {
      distros = await this.listDistros();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        available: false,
        code: "not_found",
        version: null,
        reason: `WSL is not available: ${msg}`,
        fix: "Install WSL2 (`wsl --install`) on this Windows machine.",
        capability: {
          status: "unsupported",
          isolationLevel: "unsupported",
          platform: "linux",
          mechanism: null,
          limitations: ["WSL2 is not installed or unavailable."],
          reason: msg,
        },
      };
    }

    const match = distros.find((d) => d.name === target.wsl?.distro);
    if (!match) {
      return {
        available: false,
        code: "distro_not_found",
        version: null,
        reason: `WSL distribution "${target.wsl.distro}" was not found.`,
        fix: `Installed distributions: ${distros.map((d) => d.name).join(", ") || "none"}.`,
        capability: {
          status: "unsupported",
          isolationLevel: "unsupported",
          platform: "linux",
          mechanism: null,
          limitations: [`Distribution ${target.wsl.distro} does not exist.`],
          reason: "Distribution not found.",
        },
      };
    }

    const resolved = await this.resolveRunnerBinary(target);
    if ("error" in resolved) {
      return {
        available: false,
        code: "runner_missing",
        version: null,
        reason: resolved.error,
        fix: `Install Agent Rishi CLI inside WSL (${match.name}) or set an absolute Linux path such as /home/<user>/.local/bin/agent-rishi.`,
        capability: {
          status: "unsupported",
          isolationLevel: "unsupported",
          platform: "linux",
          mechanism: null,
          limitations: ["Agent Rishi runner binary missing or broken in WSL."],
          reason: resolved.error,
        },
      };
    }

    if (!isVersionCompatible(resolved.version, this.serverVersion)) {
      return {
        available: false,
        code: "version_mismatch",
        version: resolved.version,
        reason: `WSL runner version "${resolved.version}" is incompatible with server "${this.serverVersion}".`,
        fix: `Upgrade agent-rishi inside WSL "${match.name}" to ${this.serverVersion}.`,
        capability: {
          status: "unsupported",
          isolationLevel: "unsupported",
          platform: "linux",
          mechanism: null,
          limitations: ["Runner/server version mismatch."],
          reason: `Version mismatch (${resolved.version} vs ${this.serverVersion}).`,
        },
      };
    }

    return {
      available: true,
      code: "ok",
      version: resolved.version,
      reason:
        match.state.toLowerCase() === "stopped"
          ? `Distribution "${match.name}" is currently stopped and will start on demand.`
          : null,
      fix: null,
      capability: {
        status: "degraded",
        isolationLevel: "app_guard_only",
        platform: "linux",
        mechanism: "app_path_guard",
        limitations: [
          "Agents there can reach whatever the WSL user can, the Windows drives included. Turn on the agent sandbox for a project to confine them.",
        ],
        reason: null,
      },
    };
  }

  async prepare(target: ExecutionTarget): Promise<{ version: string }> {
    const det = await this.detect(target);
    if (!det.available || !det.version) {
      throw new BackendError(det.reason ?? "WSL target is not ready", "detect_failed");
    }
    return { version: det.version };
  }

  openLink(target: ExecutionTarget, runnerHome: string, opts: { fake: boolean }): ExecLinkConfig {
    // stdout is exclusively runner protocol traffic; stderr is diagnostics.
    return execLink(this.command, [
      ...this.baseDistroArgs(target),
      "--",
      this.runnerBinaryFor(target),
      ...runnerLinkArgs("wsl", runnerHome, opts.fake),
    ]);
  }
}
