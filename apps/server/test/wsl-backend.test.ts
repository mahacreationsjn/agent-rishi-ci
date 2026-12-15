import { AGENT_RISHI_VERSION, type ExecutionTarget } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { parseWslListVerbose, WslBackend } from "../src/execution/wsl/backend";
import type { ExecResult } from "../src/services/exec";

const NOW = "2026-12-12T11:35:00.000Z";

function execRes(code: number, stdout: string, stderr: string, path = "wsl.exe"): ExecResult {
  return { code, stdout, stderr, notFound: false, timedOut: false, path };
}

function makeWslTarget(overrides: Partial<ExecutionTarget> = {}): ExecutionTarget {
  return {
    id: "wsl-ubuntu",
    name: "WSL Ubuntu",
    kind: "wsl",
    isBuiltin: false,
    workspaceRoot: "/home/qr-dev/workspaces",
    wsl: {
      distro: "Ubuntu-24.04",
      username: "qr-dev",
      runnerBinary: "agent-rishi",
    },
    ssh: null,
    docker: null,
    vaultSecretId: null,
    state: "ready",
    isolationLevel: "app_guard_only",
    sandboxCapability: null,
    lastCheckedAt: null,
    lastError: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe("Phase 3: WslBackend", () => {
  it("parses UTF-16LE wsl.exe --list --verbose output with multiple distributions", () => {
    const raw =
      "  NAME                   STATE           VERSION\r\n" +
      "* Ubuntu-24.04           Running         2\r\n" +
      "  docker-desktop         Stopped         2\r\n";
    // Simulate null-byte UTF-16LE decoding artifacts
    const withNulls = raw.split("").join("\u0000");
    expect(parseWslListVerbose(withNulls)).toEqual([
      { name: "Ubuntu-24.04", state: "Running", version: 2, isDefault: true },
      { name: "docker-desktop", state: "Stopped", version: 2, isDefault: false },
    ]);
  });

  it("reports unsupported_platform when server is not running on Windows", async () => {
    const backend = new WslBackend({ platform: "linux" });
    const det = await backend.detect(makeWslTarget());
    expect(det.available).toBe(false);
    expect(det.code).toBe("unsupported_platform");
    expect(det.capability.status).toBe("unsupported");
  });

  it("handles missing WSL installation, missing distro, and stopped distro", async () => {
    const missingWsl = new WslBackend({
      platform: "win32",
      exec: async () => execRes(1, "", "wsl.exe not found"),
    });
    expect((await missingWsl.detect(makeWslTarget())).code).toBe("not_found");

    const missingDistro = new WslBackend({
      platform: "win32",
      exec: async () => execRes(0, "  NAME STATE VERSION\n* Debian Stopped 2\n", ""),
    });
    expect((await missingDistro.detect(makeWslTarget())).code).toBe("distro_not_found");

    const stoppedOk = new WslBackend({
      platform: "win32",
      exec: async (_cmd, args) => {
        if (args.includes("--list")) {
          return execRes(
            0,
            "  NAME                   STATE           VERSION\n* Ubuntu-24.04           Stopped         2\n",
            "",
          );
        }
        return execRes(0, `${AGENT_RISHI_VERSION}\n`, "");
      },
    });
    const det = await stoppedOk.detect(makeWslTarget());
    expect(det.available).toBe(true);
    expect(det.reason).toContain("stopped");
    expect(det.capability.isolationLevel).toBe("app_guard_only");
  });

  it("rejects missing runner binary, wrong runner version, and Windows paths", async () => {
    const winPath = new WslBackend({ platform: "win32" });
    const badPathDet = await winPath.detect(
      makeWslTarget({ workspaceRoot: "C:\\Users\\qr-dev\\ws" }),
    );
    expect(badPathDet.available).toBe(false);
    expect(badPathDet.code).toBe("invalid_config");

    const missingBin = new WslBackend({
      platform: "win32",
      exec: async (_cmd, args) =>
        args.includes("--list")
          ? execRes(0, "* Ubuntu-24.04 Running 2\n", "")
          : execRes(127, "", "agent-rishi: not found"),
    });
    expect((await missingBin.detect(makeWslTarget())).code).toBe("runner_missing");

    const wrongVer = new WslBackend({
      platform: "win32",
      serverVersion: "0.9.0",
      exec: async (_cmd, args) =>
        args.includes("--list")
          ? execRes(0, "* Ubuntu-24.04 Running 2\n", "")
          : execRes(0, "0.7.0\n", ""),
    });
    expect((await wrongVer.detect(makeWslTarget())).code).toBe("version_mismatch");
  });

  it.skipIf(process.platform === "win32")("links with a runner that the link starts", async () => {
    // `echo` in place of the command: what the link says is how it was called.
    const said = async (opts: { fake: boolean }) => {
      const link = new WslBackend({ platform: "win32", command: "echo" })
        .openLink(makeWslTarget(), "/srv/w/app--p1/.runner", opts)
        .start();
      const chunks: string[] = [];
      link.stdout.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
      await new Promise((resolve) => link.onExit(resolve));
      return chunks.join("").trim();
    };
    const call = "agent-rishi runner-link --start --backend wsl --home /srv/w/app--p1/.runner";
    expect(await said({ fake: false })).toMatch(new RegExp(`^-d Ubuntu-24.04 .*-- ${call}$`));
    expect(await said({ fake: true })).toMatch(new RegExp(`${call} --fake$`));
  });

  it("resolves runner binary from ~/.local/bin and explicit absolute Linux paths", async () => {
    const probed: string[] = [];
    const backend = new WslBackend({
      platform: "win32",
      exec: async (_cmd, args) => {
        if (args.includes("--list")) return execRes(0, "* Ubuntu-24.04 Running 2\n", "");
        if (args.includes("printenv")) return execRes(0, "/home/qr-dev\n", "");
        if (args.includes("--version")) {
          const bin = args[args.indexOf("--") + 1] ?? "";
          probed.push(bin);
          if (bin === "/home/qr-dev/.local/bin/agent-rishi") {
            return execRes(0, `${AGENT_RISHI_VERSION}\n`, "");
          }
          return execRes(127, "", "not found");
        }
        return execRes(0, "", "");
      },
    });

    const det = await backend.detect(makeWslTarget());
    expect(det.available).toBe(true);
    expect(probed).toContain("/home/qr-dev/.local/bin/agent-rishi");

    // Explicit absolute path skips PATH probing.
    const absProbed: string[] = [];
    const absBackend = new WslBackend({
      platform: "win32",
      exec: async (_cmd, args) => {
        if (args.includes("--list")) return execRes(0, "* Ubuntu-24.04 Running 2\n", "");
        if (args.includes("--version")) {
          absProbed.push(args[args.indexOf("--") + 1] ?? "");
          return execRes(0, `${AGENT_RISHI_VERSION}\n`, "");
        }
        return execRes(0, "", "");
      },
    });
    const absDet = await absBackend.detect(
      makeWslTarget({
        wsl: { distro: "Ubuntu-24.04", username: "qr-dev", runnerBinary: "/opt/rishi/agent-rishi" },
      }),
    );
    expect(absDet.available).toBe(true);
    expect(absProbed).toEqual(["/opt/rishi/agent-rishi"]);
  });
});
