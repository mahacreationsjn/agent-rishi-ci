import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_RISHI_VERSION, type ExecutionTarget } from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import {
  formatUserKnownHostsOption,
  SshBackend,
  validateLocalIdentityFile,
} from "../src/execution/ssh/backend";
import {
  applyWindowsRestrictedAcl,
  computeSshKeyFingerprint,
  enrollHostKey,
} from "../src/execution/ssh/known-hosts";
import { RunnerHub } from "../src/runner/hub";
import type { Exec, ExecResult } from "../src/services/exec";

function execRes(code: number, stdout: string, stderr: string, path = "ssh"): ExecResult {
  return { code, stdout, stderr, notFound: false, timedOut: false, path };
}

const NOW = "2026-12-12T11:35:00.000Z";
const SAMPLE_PUBKEY_B64 = Buffer.from("ssh-ed25519-sample-key-material").toString("base64");
const SAMPLE_FP = computeSshKeyFingerprint(SAMPLE_PUBKEY_B64);
const CHANGED_PUBKEY_B64 = Buffer.from("attacker-changed-key-material").toString("base64");

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function makeSshTarget(overrides: Partial<ExecutionTarget> = {}): ExecutionTarget {
  return {
    id: "ssh-dev",
    name: "Remote Dev",
    kind: "ssh",
    isBuiltin: false,
    workspaceRoot: "/srv/workspaces",
    wsl: null,
    ssh: {
      host: "dev.internal",
      port: 22,
      username: "agent",
      identityFile: null,
      knownHostFingerprint: SAMPLE_FP,
      runnerBinary: "agent-rishi",
    },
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

describe("Phase 3: SshBackend", () => {
  it("builds hardened SSH args with BatchMode, StrictHostKeyChecking, no agent forwarding", () => {
    const home = mkdtempSync(join(tmpdir(), "agent-rishi-ssh-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));

    const backend = new SshBackend({ home });
    const args = backend.buildSshArgs(
      makeSshTarget({
        ssh: {
          host: "dev.internal",
          port: 22,
          username: "agent",
          identityFile: "C:\\Users\\QR-DEV\\.ssh\\id_ed25519",
          knownHostFingerprint: SAMPLE_FP,
          runnerBinary: "agent-rishi",
        },
      }),
    );
    expect(args).toContain("-i");
    expect(args).toContain("C:\\Users\\QR-DEV\\.ssh\\id_ed25519");
    expect(args).toContain("-T");
    expect(args).toContain("BatchMode=yes");
    expect(args).toContain("StrictHostKeyChecking=yes");
    expect(args).toContain("ForwardAgent=no");
    expect(args).toContain("ClearAllForwardings=yes");
    expect(args).toContain("ConnectTimeout=10");
    expect(args).toContain("ServerAliveInterval=15");
    expect(args).toContain("ServerAliveCountMax=3");
    expect(args.some((a) => a.startsWith("UserKnownHostsFile="))).toBe(true);
    expect(args.at(-1)).toBe("agent@dev.internal");
  });

  it("verifies valid host key, rejects unknown host key, and rejects changed host key", async () => {
    const home = mkdtempSync(join(tmpdir(), "agent-rishi-ssh-hk-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const knownHostsFile = join(home, "ssh", "known_hosts");

    // 1. Valid host key matches knownHostFingerprint -> enrolls in dedicated known_hosts.
    const validExec: Exec = async (cmd) => {
      if (cmd === "ssh-keyscan") {
        return execRes(0, `dev.internal ssh-ed25519 ${SAMPLE_PUBKEY_B64}\n`, "", cmd);
      }
      return execRes(0, `${AGENT_RISHI_VERSION}\n`, "", cmd);
    };
    const backend = new SshBackend({ home, knownHostsFile, exec: validExec });
    const okDet = await backend.detect(makeSshTarget());
    expect(okDet.available).toBe(true);
    expect(readFileSync(knownHostsFile, "utf8")).toContain(SAMPLE_PUBKEY_B64);

    // 2. Unknown host key (no fingerprint, not enrolled) -> fail closed, never auto-accept.
    const unverifiedBackend = new SshBackend({
      home,
      knownHostsFile: join(home, "ssh", "empty_known_hosts"),
      exec: validExec,
    });
    const unverifiedDet = await unverifiedBackend.detect(
      makeSshTarget({
        ssh: {
          host: "new.internal",
          port: 22,
          username: "agent",
          identityFile: null,
          knownHostFingerprint: null,
          runnerBinary: "agent-rishi",
        },
      }),
    );
    expect(unverifiedDet.available).toBe(false);
    expect(unverifiedDet.code).toBe("host_key_unverified");

    // 3. Changed host key -> reject immediately.
    enrollHostKey(knownHostsFile, `dev.internal ssh-ed25519 ${SAMPLE_PUBKEY_B64}`);
    const changedBackend = new SshBackend({
      home,
      knownHostsFile,
      exec: async (cmd) =>
        cmd === "ssh-keyscan"
          ? execRes(0, `dev.internal ssh-ed25519 ${CHANGED_PUBKEY_B64}\n`, "", cmd)
          : execRes(0, "", "", cmd),
    });
    const changedDet = await changedBackend.detect(makeSshTarget());
    expect(changedDet.available).toBe(false);
    expect(changedDet.code).toBe("host_key_changed");
  });

  it("handles auth failure, unreachable host, and missing remote runner", async () => {
    const home = mkdtempSync(join(tmpdir(), "agent-rishi-ssh-err-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));

    const unreachable = new SshBackend({
      home,
      exec: async () => execRes(1, "", "Connection timed out"),
    });
    expect((await unreachable.detect(makeSshTarget())).code).toBe("unreachable");

    const authFail = new SshBackend({
      home,
      exec: async (cmd) =>
        cmd === "ssh-keyscan"
          ? execRes(0, `dev.internal ssh-ed25519 ${SAMPLE_PUBKEY_B64}\n`, "", cmd)
          : execRes(255, "", "Permission denied (publickey).", cmd),
    });
    expect((await authFail.detect(makeSshTarget())).code).toBe("auth_failed");

    const runnerMissing = new SshBackend({
      home,
      exec: async (cmd) =>
        cmd === "ssh-keyscan"
          ? execRes(0, `dev.internal ssh-ed25519 ${SAMPLE_PUBKEY_B64}\n`, "", cmd)
          : execRes(127, "", "bash: agent-rishi: command not found", cmd),
    });
    expect((await runnerMissing.detect(makeSshTarget())).code).toBe("runner_missing");
  });

  it("blocks adversarial remote command injection payloads (spaces, quotes, metachars, newlines, traversal)", async () => {
    const home = mkdtempSync(join(tmpdir(), "agent-rishi-ssh-inj-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const backend = new SshBackend({ home });

    const maliciousValues = [
      "agent-rishi; rm -rf /",
      "agent-rishi && whoami",
      "agent-rishi | cat /etc/passwd",
      "$(touch /tmp/pwn)",
      "`id`",
      "agent'rishi",
      'agent"rishi',
      "agent\nrishi",
      "/srv/workspaces/../../etc",
    ];

    for (const bad of maliciousValues) {
      const det = await backend.detect(
        makeSshTarget({
          ssh: {
            host: "dev.internal",
            port: 22,
            username: "agent",
            identityFile: null,
            knownHostFingerprint: SAMPLE_FP,
            runnerBinary: bad,
          },
        }),
      );
      expect(det.available).toBe(false);
      expect(det.code).toBe("invalid_config");
    }
  });

  it("reconciles remote session state, prevents duplicate provision, and integrates with RunnerHub", async () => {
    const home = mkdtempSync(join(tmpdir(), "agent-rishi-ssh-hub-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));

    let remoteRunning = true;
    const backend = new SshBackend({
      home,
      exec: async (cmd, args) => {
        if (cmd === "ssh-keyscan") {
          return execRes(0, `dev.internal ssh-ed25519 ${SAMPLE_PUBKEY_B64}\n`, "", cmd);
        }
        if (args.includes("--version")) {
          return execRes(0, `${AGENT_RISHI_VERSION}\n`, "", cmd);
        }
        if (args.includes("runner-status")) {
          return execRes(0, remoteRunning ? "running\n" : "stopped\n", "", cmd);
        }
        return execRes(0, "", "", cmd);
      },
    });

    const target = makeSshTarget();
    const ref1 = await backend.provision({
      target,
      recordId: "rn-ssh-1",
      sessionId: "sess-1",
      projectId: "proj-12345678",
      projectSlug: "clean-app",
    });
    const ref2 = await backend.provision({
      target,
      recordId: "rn-ssh-1",
      sessionId: "sess-1",
      projectId: "proj-12345678",
      projectSlug: "clean-app",
    });
    // Duplicate provision returns identical ref without recreating.
    expect(ref2).toEqual(ref1);

    expect(await backend.state(target, ref1)).toBe("running");
    remoteRunning = false;
    expect(await backend.state(target, ref1)).toBe("stopped");

    // Verify RunnerHub accepts an SSH runner spec with ExecLinkConfig.
    const db = openDatabase(join(home, "agent-rishi.db"));
    cleanup.push(() => db.close());
    const hub = new RunnerHub({ db: db.db, store: new EventStore(db.db) });
    const link = backend.openLink(target, ref1);
    hub.add({
      id: ref1.recordId,
      backend: "ssh",
      link,
      dir: ref1.runnerHome,
      lockFile: join(home, "unused.json"),
      launch: null,
      projectId: ref1.projectId,
      sessionId: ref1.sessionId,
    });
    expect(hub.list().some((r) => r.id === "rn-ssh-1" && r.backend === "ssh")).toBe(true);
    await hub.close();
  });

  it("validates Windows/space identityFile paths, rejects missing files, and enforces Windows icacls ACLs", () => {
    const home = mkdtempSync(join(tmpdir(), "agent-rishi-ssh-win-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));

    // Supports Windows drive letters and valid spaces in local paths.
    expect(validateLocalIdentityFile("C:\\Users\\John Doe\\.ssh\\id_ed25519")).toBe(
      "C:\\Users\\John Doe\\.ssh\\id_ed25519",
    );
    expect(() => validateLocalIdentityFile("C:\\bad\npath")).toThrow();
    expect(() => validateLocalIdentityFile("C:\\bad;whoami")).toThrow();
    expect(() => validateLocalIdentityFile("C:\\Users\\..\\secret")).toThrow();
    expect(() =>
      validateLocalIdentityFile(join(home, "nonexistent_key"), { checkExists: true }),
    ).toThrow(/not found/);

    const realKey = join(home, "id_ed25519");
    writeFileSync(realKey, "dummy-key");
    expect(validateLocalIdentityFile(realKey, { checkExists: true })).toBe(realKey);

    // Windows icacls ACL enforcement and verification.
    const icaclsCalls: string[][] = [];
    const knownHostsFile = join(home, "ssh", "known_hosts");
    enrollHostKey(knownHostsFile, `dev.internal ssh-ed25519 ${SAMPLE_PUBKEY_B64}`, {
      platform: "win32",
      username: "QR-DEV",
      runIcacls: (args) => {
        icaclsCalls.push(args);
        return `${args[0]} QR-DEV:(F)`;
      },
    });
    expect(icaclsCalls.some((c) => c.includes("/inheritance:r") && c.includes("QR-DEV:(F)"))).toBe(
      true,
    );
    const aclTargets = icaclsCalls.filter((c) => c.includes("/inheritance:r")).map((c) => c[0]);
    expect(aclTargets).toEqual([knownHostsFile, join(home, "ssh")]);

    const domainCalls: string[][] = [];
    enrollHostKey(knownHostsFile, `dev.internal ssh-ed25519 ${SAMPLE_PUBKEY_B64}`, {
      platform: "win32",
      username: "QR-DEV",
      domain: "QR-DEV",
      runIcacls: (args) => {
        domainCalls.push(args);
        return `${args[0]} QR-DEV\\QR-DEV:(F)`;
      },
    });
    expect(domainCalls).toContainEqual([
      knownHostsFile,
      "/inheritance:r",
      "/grant:r",
      "QR-DEV\\QR-DEV:(F)",
    ]);
    expect(domainCalls).toContainEqual([
      join(home, "ssh"),
      "/inheritance:r",
      "/grant:r",
      "QR-DEV\\QR-DEV:(OI)(CI)(F)",
    ]);

    expect(() =>
      applyWindowsRestrictedAcl(knownHostsFile, {
        username: "QR-DEV",
        runIcacls: (args) => (args.length === 1 ? `${args[0]} BUILTIN\\Users:(RX)` : "ok"),
      }),
    ).toThrow(/ACL verification failed/);
  });

  it("quotes UserKnownHostsFile with spaces across Windows/Linux/macOS and parses cleanly in OpenSSH", async () => {
    // 1. Windows-style path with spaces
    expect(formatUserKnownHostsOption("C:\\Users\\John Doe\\.agent-rishi\\ssh\\known_hosts")).toBe(
      'UserKnownHostsFile="C:\\Users\\John Doe\\.agent-rishi\\ssh\\known_hosts"',
    );

    // 2. Linux/macOS-style path with spaces
    expect(formatUserKnownHostsOption("/tmp/agent rishi/ssh/known_hosts")).toBe(
      'UserKnownHostsFile="/tmp/agent rishi/ssh/known_hosts"',
    );

    // 3. Path without spaces
    expect(formatUserKnownHostsOption("/tmp/agent-rishi/ssh/known_hosts")).toBe(
      "UserKnownHostsFile=/tmp/agent-rishi/ssh/known_hosts",
    );

    // 4. Rejects unsafe quotes/control characters
    expect(() => formatUserKnownHostsOption('/tmp/bad"quote/known_hosts')).toThrow();
    expect(() => formatUserKnownHostsOption("/tmp/bad\nline/known_hosts")).toThrow();

    // 5. Real OpenSSH (-G) parses the quoted option without splitting on spaces
    const spaceDir = mkdtempSync(join(tmpdir(), "agent rishi ssh spaces "));
    cleanup.push(() => rmSync(spaceDir, { recursive: true, force: true }));
    const spaceKnownHosts = join(spaceDir, "known_hosts");

    const backend = new SshBackend({
      home: spaceDir,
      knownHostsFile: spaceKnownHosts,
      exec: async (cmd) =>
        cmd === "ssh-keyscan"
          ? execRes(0, `dev.internal ssh-ed25519 ${SAMPLE_PUBKEY_B64}\n`, "", cmd)
          : execRes(0, `${AGENT_RISHI_VERSION}\n`, "", cmd),
    });

    const args = backend.buildSshArgs(makeSshTarget());
    const khOpt = args.find((a) => a.startsWith("UserKnownHostsFile=")) ?? "";
    expect(khOpt).toBe(`UserKnownHostsFile="${spaceKnownHosts}"`);

    const sshOut = execFileSync("ssh", ["-F", "/dev/null", "-G", "-o", khOpt, "dev.internal"], {
      encoding: "utf8",
    });
    expect(sshOut).toContain(`userknownhostsfile ${spaceKnownHosts}`);

    // 6. Enrollment and host-key checks work with space-containing path without stray files
    const okDet = await backend.detect(makeSshTarget());
    expect(okDet.available).toBe(true);
    expect(existsSync(spaceKnownHosts)).toBe(true);
    expect(readFileSync(spaceKnownHosts, "utf8")).toContain(SAMPLE_PUBKEY_B64);
  });
});
