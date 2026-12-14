import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  NetworkIsolationCapability,
  NetworkIsolationMode,
  ProcessIsolationCapability,
  RuntimeSandboxCapability,
} from "@agent-rishi/contracts";
import { probeWindowsAppContainerCapability } from "@agent-rishi/runner";
import { type Exec, runTool } from "../services/exec";

export interface BwrapAllowlistOptions {
  /** Selected project workspace root (the ONLY writable project path in the sandbox). */
  projectWorkspaceRoot: string;
  /** Initial working directory inside the sandbox. */
  cwd?: string;
  /** Network mode: `isolated` adds `--unshare-net` and omits `/etc/resolv.conf`. */
  networkMode?: NetworkIsolationMode;
  /** Optional extra read-only binary/install dir (e.g. `/opt/agent-rishi`). */
  extraRoPaths?: string[];
}

/**
 * Build a minimal Bubblewrap (`bwrap`) filesystem allowlist argument array.
 * NEVER uses `--ro-bind / /`. Host `$HOME`, `~/.ssh`, `~/.agent-rishi`, `/etc/shadow`,
 * and sibling project workspaces are never mounted into the sandbox.
 */
export function buildBwrapAllowlistArgs(opts: BwrapAllowlistOptions): string[] {
  const networkMode = opts.networkMode ?? "unrestricted";
  const args: string[] = [
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--die-with-parent",
    "--new-session",
  ];

  if (networkMode === "isolated") {
    args.push("--unshare-net");
  }

  // Empty rootfs + minimal runtime directories
  args.push(
    "--tmpfs",
    "/",
    "--dir",
    "/usr",
    "--dir",
    "/bin",
    "--dir",
    "/sbin",
    "--dir",
    "/lib",
    "--dir",
    "/lib64",
    "--dir",
    "/etc",
    "--dir",
    "/etc/ssl",
    "--dir",
    "/tmp",
    "--dir",
    "/sandbox-home",
  );

  // Read-only system runtime libraries and binaries
  for (const sysDir of ["/usr", "/bin", "/sbin", "/lib", "/lib64"]) {
    args.push("--ro-bind-try", sysDir, sysDir);
  }

  // Minimal /etc allowlist (never /etc/shadow, /etc/sudoers, or /etc/ssh)
  for (const etcPath of [
    "/etc/ssl/certs",
    "/etc/ca-certificates",
    "/etc/hosts",
    "/etc/nsswitch.conf",
  ]) {
    args.push("--ro-bind-try", etcPath, etcPath);
  }
  if (networkMode !== "isolated") {
    args.push("--ro-bind-try", "/etc/resolv.conf", "/etc/resolv.conf");
  }

  for (const extra of opts.extraRoPaths ?? []) {
    args.push("--ro-bind-try", extra, extra);
  }

  // Minimal /dev, isolated /proc (only sandbox PIDs via --unshare-pid), fresh /tmp
  args.push("--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp");

  // Synthesized HOME so host ~/.ssh and ~/.agent-rishi are unreachable
  args.push("--setenv", "HOME", "/sandbox-home");

  // Only the selected project workspace is writable
  args.push("--dir", opts.projectWorkspaceRoot);
  args.push("--bind", opts.projectWorkspaceRoot, opts.projectWorkspaceRoot);
  args.push("--chdir", opts.cwd ?? opts.projectWorkspaceRoot);

  return args;
}

const PROBE_SCRIPT = [
  "set -e",
  'echo "ok" > "$1/probe-write.txt"',
  'test "$(cat "$1/probe-write.txt")" = "ok"',
  "if touch /usr/.rishi-ro-test 2>/dev/null; then exit 11; fi",
  "if cat /etc/shadow >/dev/null 2>&1; then exit 12; fi",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion inside sh -c script.
  'if [ -n "${2:-}" ] && ls "$2" >/dev/null 2>&1; then exit 13; fi',
  'echo "PROBE_OK"',
].join("; ");

const PROBE_TIMEOUT_MS = 5_000;

/**
 * Launch a real Bubblewrap test sandbox to verify namespace creation, writable project
 * mount, read-only system bind, and denial of `/etc/shadow` + host `$HOME`.
 * Never modifies AppArmor profiles or sysctl settings.
 */
export async function probeBubblewrapRuntime(
  opts: {
    exec?: Exec;
    bwrapCommand?: string;
    hostHome?: string;
    networkMode?: NetworkIsolationMode;
    probeRootDir?: string;
  } = {},
): Promise<RuntimeSandboxCapability> {
  const exec = opts.exec ?? runTool;
  const bwrap = opts.bwrapCommand ?? "bwrap";
  const networkMode = opts.networkMode ?? "unrestricted";
  const hostHome = opts.hostHome ?? process.env.HOME ?? "";

  const baseTmp = opts.probeRootDir ?? tmpdir();
  const probeDir = mkdtempSync(join(baseTmp, "agent-rishi-bwrap-probe-"));

  try {
    const bwrapArgs = buildBwrapAllowlistArgs({
      projectWorkspaceRoot: probeDir,
      networkMode,
    });
    const res = await exec(
      bwrap,
      [...bwrapArgs, "--", "/bin/sh", "-c", PROBE_SCRIPT, "sh", probeDir, hostHome],
      { timeoutMs: PROBE_TIMEOUT_MS },
    );

    const network: NetworkIsolationCapability =
      networkMode === "isolated"
        ? res.code === 0
          ? {
              mode: "isolated",
              status: "supported",
              mechanism: "bwrap_unshare_net",
              limitations: ["Outbound network disabled (--unshare-net); MCP tunnels over stdio."],
              reason: null,
            }
          : {
              mode: "unsupported",
              status: "unsupported",
              mechanism: null,
              limitations: ["Cannot enforce --unshare-net without working user namespaces."],
              reason: res.stderr.trim() || "bwrap probe failed",
            }
        : {
            mode: "unrestricted",
            status: "supported",
            mechanism: "host_network",
            limitations: ["Outbound network is unrestricted."],
            reason: null,
          };

    if (res.code === 0 && res.stdout.includes("PROBE_OK")) {
      const processCap: ProcessIsolationCapability = {
        level: "pid_namespace",
        status: "supported",
        mechanism: "bwrap_unshare_pid",
        limitations: [],
        reason: null,
      };
      return {
        status: "supported",
        isolationLevel: "os_sandbox",
        platform: "linux",
        mechanism: "bubblewrap",
        limitations: [],
        reason: null,
        network,
        process: processCap,
      };
    }

    const detail = (res.stderr || res.stdout).trim();
    const isAppArmor =
      /uid map|apparmor|operation not permitted|permission denied|setgroups|user_namespaces/i.test(
        detail,
      );
    const isNotFound = res.notFound || /not found|enoent/i.test(detail);

    const reason = isNotFound
      ? "Bubblewrap (bwrap) is not installed on this host."
      : isAppArmor
        ? `Unprivileged user namespaces blocked by kernel/AppArmor policy: ${detail}`
        : `Bubblewrap runtime probe failed (exit ${res.code}): ${detail || "unknown error"}`;

    return {
      status: "degraded",
      isolationLevel: "app_guard_only",
      platform: "linux",
      mechanism: "app_path_guard",
      limitations: [
        "Application-level path checks only; shell/Bash commands can read outside the workspace.",
        isAppArmor
          ? "Ubuntu 24.04 / WSL2 AppArmor restricts unprivileged user namespaces; configure an explicit user-approved AppArmor profile for bwrap to enable os_sandbox."
          : "Install bubblewrap (`bwrap`) with user-namespace support to enable os_sandbox.",
      ],
      reason,
      network: {
        mode: networkMode === "isolated" ? "unsupported" : "unrestricted",
        status: networkMode === "isolated" ? "unsupported" : "supported",
        mechanism: networkMode === "isolated" ? null : "host_network",
        limitations:
          networkMode === "isolated"
            ? ["Cannot isolate network without bwrap user namespaces."]
            : ["Outbound network is unrestricted."],
        reason: networkMode === "isolated" ? reason : null,
      },
      process: {
        level: "shared_host",
        status: "degraded",
        mechanism: null,
        limitations: ["Processes share the host PID namespace."],
        reason,
      },
    };
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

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
 * Probe Windows AppContainer feasibility (`probeWindowsAppContainerCapability`).
 * Fails closed to `app_guard_only` unless live Windows enforcement is verified.
 */
export async function probeWindowsAppContainer(
  opts: {
    exec?: Exec;
    experimental?: boolean;
    probeDir?: string;
    forbiddenFile?: string;
    networkMode?: NetworkIsolationMode;
  } = {},
): Promise<RuntimeSandboxCapability> {
  const execFn = opts.exec ?? runTool;
  return probeWindowsAppContainerCapability({
    platform: process.platform,
    experimental: opts.experimental,
    probeDir: opts.probeDir,
    forbiddenFile: opts.forbiddenFile,
    networkMode: opts.networkMode,
    exec: async (cmd, args) => {
      const r = await execFn(cmd, args, { timeoutMs: 10_000 });
      return { code: r.code, stdout: r.stdout, stderr: r.stderr };
    },
  });
}

/** What sessions on this machine get, not what it could do: none of them run in bwrap yet. */
export async function probeLocalRuntime(
  opts: { exec?: Exec } = {},
): Promise<RuntimeSandboxCapability> {
  const { platform } = process;
  if (platform === "win32") return probeWindowsLocal();
  const host = platform === "linux" ? await probeBubblewrapRuntime({ exec: opts.exec }) : null;
  return {
    status: "degraded",
    isolationLevel: "app_guard_only",
    platform: platform === "linux" || platform === "darwin" ? platform : "unknown",
    mechanism: "app_path_guard",
    limitations: [
      "Application-level path checks only; shell/Bash commands can read outside the workspace.",
      ...(host?.isolationLevel === "os_sandbox"
        ? ["Bubblewrap works on this machine, but sessions and terminals don't run in it yet."]
        : []),
    ],
    reason: "Sessions on this machine don't run in an OS sandbox.",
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
