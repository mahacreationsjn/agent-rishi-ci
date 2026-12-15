import { describe, expect, it } from "vitest";
import { runArgs } from "../src/execution/docker/args";
import {
  probeDockerHardened,
  probeLocalRuntime,
  probeWindowsLocal,
} from "../src/execution/sandbox-probe";
import { resolveIsolatedProjectWorkspace } from "../src/execution/workspace-isolation";
import type { ExecResult } from "../src/services/exec";

function execRes(code: number, stdout: string, stderr: string, notFound = false): ExecResult {
  return { code, stdout, stderr, notFound, timedOut: false, path: "probe" };
}

describe("Runtime isolation capability probes", () => {
  it.skipIf(process.platform === "win32")(
    "never claims a sandbox for every session here, and says where to turn it on",
    () => {
      const cap = probeLocalRuntime({ problemOf: () => null });
      expect(cap).toMatchObject({ status: "degraded", isolationLevel: "app_guard_only" });
      expect(cap.process?.level).toBe("shared_host");
      expect(cap.network?.mode).toBe("unrestricted");
      expect(cap.limitations.join(" ")).toContain("turn on the agent sandbox for a project");
      const without = probeLocalRuntime({ problemOf: () => "Bubblewrap isn't installed" });
      expect(without.limitations.join(" ")).toContain("Bubblewrap isn't installed.");
    },
  );

  it("reports Docker hardened container capabilities and unreachable daemon honestly", async () => {
    const ok = await probeDockerHardened({
      networkMode: "isolated",
      exec: async () => execRes(0, "27.1.1\n", ""),
    });
    expect(ok.status).toBe("supported");
    expect(ok.isolationLevel).toBe("container_isolation");
    expect(ok.limitations.some((l) => l.includes("shares the host kernel"))).toBe(true);
    expect(ok.process?.level).toBe("container_pid");
    expect(ok.network?.mode).toBe("isolated");

    const down = await probeDockerHardened({
      exec: async () => execRes(1, "", "Cannot connect to the Docker daemon", false),
    });
    expect(down.status).toBe("unsupported");
    expect(down.isolationLevel).toBe("unsupported");
    expect(down.process?.level).toBe("unsupported");
    expect(down.network?.mode).toBe("unsupported");
  });

  it("reports Windows Local honestly as app_guard_only without claiming OS sandbox", () => {
    const win = probeWindowsLocal();
    expect(win.status).toBe("degraded");
    expect(win.isolationLevel).toBe("app_guard_only");
    expect(win.platform).toBe("win32");
    expect(win.limitations.some((l) => l.includes("Restricted Token and Job Object alone"))).toBe(
      true,
    );
    expect(win.process?.level).toBe("shared_host");
    expect(win.network?.mode).toBe("unrestricted");
  });

  it("enforces hardened Docker runArgs (read-only rootfs, no docker.sock, optional --network none)", () => {
    const args = runArgs(
      { backend: "docker", container: "agent-rishi-rn-1", volume: "agent-rishi-rn-1-data" },
      {
        recordId: "rn-1",
        sessionId: "s-1",
        projectId: "p-1",
        image: "agent-rishi-runner:0.8.2",
        cpus: 2,
        memoryMb: 4096,
        fake: false,
      },
      "inst01",
      "0.8.2",
      { networkIsolated: true },
    );
    expect(args).toContain("--read-only");
    expect(args).toContain("--cap-drop");
    expect(args).toContain("ALL");
    expect(args).toContain("no-new-privileges");
    expect(args).toContain("--network");
    expect(args).toContain("none");
    expect(args.join(" ")).not.toContain("docker.sock");
  });

  it("assigns disjoint per-project isolated workspace roots and rejects .. traversal", () => {
    const target = {
      id: "wsl-1",
      name: "WSL",
      kind: "wsl" as const,
      isBuiltin: false,
      workspaceRoot: "/srv/workspaces",
      wsl: { distro: "Ubuntu-24.04", username: null, runnerBinary: "agent-rishi" },
      ssh: null,
      docker: null,
      vaultSecretId: null,
      state: "ready" as const,
      isolationLevel: "os_sandbox" as const,
      sandboxCapability: null,
      lastCheckedAt: null,
      lastError: null,
      createdAt: "2026-12-12T10:00:00.000Z",
      updatedAt: "2026-12-12T10:00:00.000Z",
    };

    const wsA = resolveIsolatedProjectWorkspace(
      target,
      { id: "proj-aaaa1111", slug: "alpha", execution: { backend: "wsl", targetId: "wsl-1" } },
      "sess-1111",
    );
    const wsB = resolveIsolatedProjectWorkspace(
      target,
      { id: "proj-bbbb2222", slug: "beta", execution: { backend: "wsl", targetId: "wsl-1" } },
      "sess-2222",
    );
    expect(wsA.projectRoot).toBe("/srv/workspaces/alpha--proj-aaa");
    expect(wsB.projectRoot).toBe("/srv/workspaces/beta--proj-bbb");
    expect(wsA.projectRoot).not.toBe(wsB.projectRoot);

    expect(() =>
      resolveIsolatedProjectWorkspace(
        target,
        {
          id: "proj-bad",
          slug: "bad",
          execution: {
            backend: "wsl",
            targetId: "wsl-1",
            workspaceRootOverride: "/srv/workspaces/../../etc",
          },
        },
        "sess-bad",
      ),
    ).toThrow(/traversal/);
  });
});
