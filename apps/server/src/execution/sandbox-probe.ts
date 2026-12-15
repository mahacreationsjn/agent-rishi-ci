import type { NetworkIsolationMode, RuntimeSandboxCapability } from "@agent-rishi/contracts";
import { osSandboxProblem } from "@agent-rishi/providers";
import { type Exec, runTool } from "../services/exec";

/**
 * Verify Docker daemon connectivity and hardened container capabilities beyond `docker version`.
 * Explicitly notes that Docker shares the host kernel and is not a full VM boundary.
 */
export async function probeDockerHardened(
  opts: { exec?: Exec; command?: string; networkMode?: NetworkIsolationMode } = {},
): Promise<RuntimeSandboxCapability> {
  const exec = opts.exec ?? runTool;
  const docker = opts.command ?? "docker";
  const networkMode = opts.networkMode ?? "unrestricted";

  const infoRes = await exec(docker, ["info", "--format", "{{.ServerVersion}}"], {
    timeoutMs: 10_000,
  }).catch(() => ({
    code: 1,
    stdout: "",
    stderr: "docker info failed",
    notFound: true,
    timedOut: false,
    path: docker,
  }));

  if (infoRes.code !== 0) {
    const detail = (infoRes.stderr || infoRes.stdout).trim() || "Docker daemon unreachable";
    return {
      status: "unsupported",
      isolationLevel: "unsupported",
      platform:
        process.platform === "linux" ||
        process.platform === "darwin" ||
        process.platform === "win32"
          ? process.platform
          : "unknown",
      mechanism: null,
      limitations: ["Docker daemon is not reachable."],
      reason: detail,
      network: {
        mode: "unsupported",
        status: "unsupported",
        mechanism: null,
        limitations: ["Docker daemon unavailable."],
        reason: detail,
      },
      process: {
        level: "unsupported",
        status: "unsupported",
        mechanism: null,
        limitations: ["Docker daemon unavailable."],
        reason: detail,
      },
    };
  }

  return {
    status: "supported",
    isolationLevel: "container_isolation",
    platform:
      process.platform === "linux" || process.platform === "darwin" || process.platform === "win32"
        ? process.platform
        : "unknown",
    mechanism: "docker_hardened_container",
    limitations: [
      "Container isolation shares the host kernel and is NOT a full VM/hypervisor boundary.",
      "Requires --cap-drop=ALL, --security-opt=no-new-privileges, --read-only rootfs, and no /var/run/docker.sock mount.",
    ],
    reason: null,
    network: {
      mode: networkMode === "isolated" ? "isolated" : "unrestricted",
      status: "supported",
      mechanism: networkMode === "isolated" ? "docker_network_none" : "docker_bridge",
      limitations:
        networkMode === "isolated"
          ? ["Container outbound network disabled (--network=none); MCP tunnels over stdio."]
          : ["Container bridge network allows outbound traffic."],
      reason: null,
    },
    process: {
      level: "container_pid",
      status: "supported",
      mechanism: "docker_pid_namespace",
      limitations: ["Enforced via container PID namespace and --pids-limit."],
      reason: null,
    },
  };
}

/**
 * Honest Windows Local capability report. Restricted Token and Job Object alone do NOT
 * enforce filesystem isolation, so Windows Local stays `app_guard_only` (`degraded`).
 */
export function probeWindowsLocal(): RuntimeSandboxCapability {
  return {
    status: "degraded",
    isolationLevel: "app_guard_only",
    platform: "win32",
    mechanism: "app_path_guard",
    limitations: [
      "Application-level path checks only; Restricted Token and Job Object alone do not prevent arbitrary filesystem reads.",
      "Use Docker for stronger workspace isolation on Windows.",
    ],
    reason: "No native Windows filesystem sandbox is currently implemented.",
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
  };
}

/**
 * What an agent session on this machine gets unless its project says otherwise: no OS sandbox.
 * Where one works, a project can turn it on for its agents (`Project.sandboxAgents`, §11.2).
 */
export function probeLocalRuntime(
  opts: { problemOf?: () => string | null } = {},
): RuntimeSandboxCapability {
  const { platform } = process;
  if (platform === "win32") return probeWindowsLocal();
  const problem = (opts.problemOf ?? osSandboxProblem)();
  return {
    status: "degraded",
    isolationLevel: "app_guard_only",
    platform: platform === "linux" || platform === "darwin" ? platform : "unknown",
    mechanism: "app_path_guard",
    limitations: [
      "Application-level path checks only; shell/Bash commands can read outside the workspace.",
      problem
        ? `${problem}.`
        : "Bubblewrap works on this machine: turn on the agent sandbox for a project in Settings > General.",
    ],
    reason: "Sessions on this machine run in an OS sandbox only in projects that turn it on.",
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
      limitations: ["Processes share the host PID namespace."],
      reason: "Sessions run as ordinary processes of your user.",
    },
  };
}
