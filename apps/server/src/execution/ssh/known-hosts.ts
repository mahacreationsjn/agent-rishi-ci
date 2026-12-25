import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname } from "node:path";
import { windowsTool } from "@agent-rishi/providers";
import type { Exec } from "../../services/exec";

export type HostKeyCheckResult =
  | { status: "valid"; fingerprint: string }
  | { status: "unverified"; fingerprint: string; keyLine: string }
  | { status: "changed"; expected: string; actual: string }
  | { status: "unreachable"; reason: string };

/** Compute OpenSSH-style `SHA256:<base64>` fingerprint from a base64 public key blob. */
export function computeSshKeyFingerprint(base64Key: string): string {
  const digest = createHash("sha256").update(Buffer.from(base64Key, "base64")).digest("base64");
  return `SHA256:${digest.replace(/=+$/, "")}`;
}

function hostKeyToken(host: string, port: number): string {
  return port === 22 ? host : `[${host}]:${port}`;
}

/** Look up an enrolled key line for `host:port` in the dedicated `known_hosts` file. */
export function findEnrolledHostKey(
  knownHostsFile: string,
  host: string,
  port: number,
): { fingerprint: string; line: string } | null {
  if (!existsSync(knownHostsFile)) return null;
  const targetToken = hostKeyToken(host, port);
  const lines = readFileSync(knownHostsFile, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  for (const line of lines) {
    const parts = line.split(/\s+/);
    const hostList = parts[0];
    const keyBlob = parts[2];
    if (!hostList || !keyBlob) continue;
    const hosts = hostList.split(",");
    if (hosts.includes(targetToken)) {
      return { fingerprint: computeSshKeyFingerprint(keyBlob), line };
    }
  }
  return null;
}

/** `text` without the enrolled lines of `host:port`. */
function withoutHost(text: string, host: string, port: number): string[] {
  const token = hostKeyToken(host, port);
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.split(/\s+/)[0]?.split(",").includes(token));
}

/** Remove what was enrolled for `host:port`: its fingerprint is no longer one the user confirmed. */
export function forgetHostKey(knownHostsFile: string, host: string, port: number): void {
  if (!findEnrolledHostKey(knownHostsFile, host, port)) return;
  const left = withoutHost(readFileSync(knownHostsFile, "utf8"), host, port);
  // The same file, so its permissions stay.
  writeFileSync(knownHostsFile, left.length ? `${left.join("\n")}\n` : "");
}

export interface AclRunner {
  platform?: NodeJS.Platform;
  username?: string;
  domain?: string;
  inherit?: boolean;
  runIcacls?: (args: string[]) => string;
}

function defaultRunIcacls(args: string[]): string {
  return execFileSync(windowsTool("icacls.exe"), args, { encoding: "utf8", windowsHide: true });
}

/**
 * Apply restrictive Windows NTFS ACLs to `targetPath` using `icacls`
 * (`/inheritance:r /grant:r <user>:(F)`) and verify no broad `Users` or `Everyone` ACE remains.
 */
export function applyWindowsRestrictedAcl(targetPath: string, acl: AclRunner = {}): void {
  const run = acl.runIcacls ?? defaultRunIcacls;
  const user = acl.username ?? userInfo().username;
  if (!user) {
    throw new Error("Cannot determine current Windows username for icacls ACL");
  }
  const domain = acl.domain ?? (acl.username ? undefined : process.env.USERDOMAIN);
  const principal = domain && !user.includes("\\") ? `${domain}\\${user}` : user;
  const permission = acl.inherit ? `${principal}:(OI)(CI)(F)` : `${principal}:(F)`;
  run([targetPath, "/inheritance:r", "/grant:r", permission]);
  const verifyOut = run([targetPath]);
  if (/\b(Everyone|BUILTIN\\Users|NT AUTHORITY\\Authenticated Users)\b/i.test(verifyOut)) {
    throw new Error(`Windows ACL verification failed for ${targetPath}: broad access remains`);
  }
}

/**
 * Persist a user-confirmed host key into the dedicated `known_hosts` file.
 * Uses mode 0700/0600 on POSIX and explicit `icacls` ACLs on Windows NTFS.
 */
export function enrollHostKey(knownHostsFile: string, keyLine: string, acl: AclRunner = {}): void {
  const dir = dirname(knownHostsFile);
  const platform = acl.platform ?? process.platform;

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const existing = existsSync(knownHostsFile) ? readFileSync(knownHostsFile, "utf8") : "";
  const lines = existing
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.includes(keyLine.trim())) {
    lines.push(keyLine.trim());
  }
  writeFileSync(knownHostsFile, `${lines.join("\n")}\n`, { mode: 0o600 });

  if (platform === "win32") {
    // Restrict the file before locking down the parent directory so Windows icacls
    // does not hit Access Denied when resolving inheritance under %TEMP%.
    applyWindowsRestrictedAcl(knownHostsFile, acl);
    applyWindowsRestrictedAcl(dir, { ...acl, inherit: true });
  }
}

/**
 * Verify a remote SSH host's public key against `expectedFingerprint` and the dedicated
 * `known_hosts` file. Never silently accepts unknown keys and rejects changed keys.
 */
export async function verifyHostKey(opts: {
  exec: Exec;
  host: string;
  port: number;
  knownHostsFile: string;
  expectedFingerprint: string | null;
  acl?: AclRunner;
}): Promise<HostKeyCheckResult> {
  const { exec, host, port, knownHostsFile, expectedFingerprint, acl } = opts;
  const scanRes = await exec("ssh-keyscan", ["-p", String(port), "-T", "10", host], {
    timeoutMs: 12_000,
  });
  if (scanRes.code !== 0) {
    return {
      status: "unreachable",
      reason: scanRes.stderr.trim() || `ssh-keyscan failed (exit ${scanRes.code})`,
    };
  }

  const keyLines = scanRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  if (keyLines.length === 0) {
    return { status: "unreachable", reason: `No SSH host key returned by ${host}:${port}` };
  }

  const chosen = keyLines.find((l) => l.includes("ssh-ed25519")) ?? keyLines[0];
  if (!chosen) {
    return { status: "unreachable", reason: `No SSH host key returned by ${host}:${port}` };
  }
  const parts = chosen.split(/\s+/);
  const keyBlob = parts[2];
  if (!keyBlob) {
    return { status: "unreachable", reason: "Malformed host key from ssh-keyscan" };
  }
  const actualFingerprint = computeSshKeyFingerprint(keyBlob);
  const enrolled = findEnrolledHostKey(knownHostsFile, host, port);

  // The target's fingerprint is what the user confirmed; a key enrolled for it is only what `ssh`
  // reads, and is no confirmation once the fingerprint is gone or another.
  if (!expectedFingerprint) {
    return { status: "unverified", fingerprint: actualFingerprint, keyLine: chosen };
  }
  if (expectedFingerprint !== actualFingerprint) {
    return { status: "changed", expected: expectedFingerprint, actual: actualFingerprint };
  }
  if (enrolled?.fingerprint !== actualFingerprint) {
    forgetHostKey(knownHostsFile, host, port);
    enrollHostKey(knownHostsFile, chosen, acl);
  }
  return { status: "valid", fingerprint: actualFingerprint };
}
