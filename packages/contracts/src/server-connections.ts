import { z } from "zod";
import { Id, Timestamp } from "./common";

/**
 * Server Connections (Desktop / UI -> Agent Rishi Server).
 *
 * Strictly separate from `ExecutionTarget`: a `ServerConnection` describes which Agent Rishi
 * Server instance the UI/Desktop attaches to (local, remote HTTP/HTTPS, SSH-tunneled, or WSL2).
 * Source of truth lives client-side (`~/.agent-rishi/desktop/servers.json` for metadata and the
 * Desktop OS Keychain for credentials), never in a server's SQLite database.
 */

export const ServerConnectionKind = z.enum(["local", "http", "ssh", "wsl"]);
export type ServerConnectionKind = z.infer<typeof ServerConnectionKind>;

export const ServerConnectionStatus = z.enum([
  "unknown",
  "connected",
  "unreachable",
  "auth_failed",
]);
export type ServerConnectionStatus = z.infer<typeof ServerConnectionStatus>;

/**
 * Terminal shell preference for Desktop/Server preferences (`Settings -> Server -> Preferences`).
 * Applied to interactive PTY terminals and agent shell tools where supported.
 */
export const TerminalShellPreference = z.enum(["auto", "bash", "zsh", "sh", "pwsh", "cmd"]);
export type TerminalShellPreference = z.infer<typeof TerminalShellPreference>;

/**
 * SSH tunnel parameters for connecting the Desktop UI to a remote Agent Rishi Server
 * (`ssh -N -L 127.0.0.1:<localPort>:127.0.0.1:<remotePort>`). Distinct from `SshTargetConfig`,
 * which runs an `ExecutionTarget` runner over stdio without port forwarding.
 */
export const SshServerConnectionConfig = z.object({
  host: z.string().min(1),
  port: z.int().min(1).max(65535).default(22),
  username: z.string().min(1),
  identityFile: z.string().nullable().default(null),
  remotePort: z.int().min(1).max(65535).default(4317),
  knownHostFingerprint: z.string().nullable().default(null),
});
export type SshServerConnectionConfig = z.infer<typeof SshServerConnectionConfig>;

/**
 * WSL2 server connection parameters for attaching Desktop to an Agent Rishi Server running
 * inside a local Windows Subsystem for Linux distribution.
 */
export const WslServerConnectionConfig = z.object({
  distro: z.string().min(1),
  username: z.string().nullable().default(null),
  remotePort: z.int().min(1).max(65535).default(4317),
});
export type WslServerConnectionConfig = z.infer<typeof WslServerConnectionConfig>;

/**
 * One Agent Rishi Server connection entry in the client-side registry.
 * Never carries raw tokens or passphrases; credentials are referenced via `keychainRef`
 * in the Desktop OS Keychain.
 */
export const ServerConnection = z
  .object({
    id: Id,
    name: z.string().min(1).max(80),
    kind: ServerConnectionKind,
    isDefault: z.boolean().default(false),
    /** Base HTTP(S) URL for `local` and `http` connections; null for `ssh` and `wsl` tunnels. */
    url: z.string().url().nullable().default(null),
    ssh: SshServerConnectionConfig.nullable().default(null),
    wsl: WslServerConnectionConfig.nullable().default(null),
    /** OS Keychain reference id on the Desktop host; never a secret value. */
    keychainRef: z.string().min(1).nullable().default(null),
    hasCredential: z.boolean().default(false),
    terminalShell: TerminalShellPreference.default("auto"),
    status: ServerConnectionStatus.default("unknown"),
    lastCheckedAt: Timestamp.nullable().default(null),
    lastError: z.string().nullable().default(null),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .superRefine((val, ctx) => {
    if ((val.kind === "local" || val.kind === "http") && !val.url) {
      ctx.addIssue({
        code: "custom",
        path: ["url"],
        message: `${val.kind} server connection requires url`,
      });
    }
    if (val.kind === "ssh" && !val.ssh) {
      ctx.addIssue({
        code: "custom",
        path: ["ssh"],
        message: "ssh server connection requires ssh configuration",
      });
    }
    if (val.kind === "wsl" && !val.wsl) {
      ctx.addIssue({
        code: "custom",
        path: ["wsl"],
        message: "wsl server connection requires wsl configuration",
      });
    }
  });
export type ServerConnection = z.infer<typeof ServerConnection>;

/** Client-side registry file schema (`~/.agent-rishi/desktop/servers.json`). */
export const ServerConnectionRegistry = z.object({
  version: z.literal(1).default(1),
  activeConnectionId: Id.nullable().default(null),
  connections: z.array(ServerConnection).default([]),
});
export type ServerConnectionRegistry = z.infer<typeof ServerConnectionRegistry>;

/** Request payload to add a Desktop ServerConnection (credential goes to OS Keychain only). */
export const CreateServerConnectionRequest = z
  .object({
    name: z.string().trim().min(1).max(80),
    kind: ServerConnectionKind,
    url: z.string().url().nullable().optional(),
    ssh: SshServerConnectionConfig.nullable().optional(),
    wsl: WslServerConnectionConfig.nullable().optional(),
    terminalShell: TerminalShellPreference.default("auto"),
    /** Write-only secret/token stored in Desktop OS Keychain; never persisted in servers.json. */
    credential: z.string().min(1).optional(),
  })
  .superRefine((val, ctx) => {
    if ((val.kind === "local" || val.kind === "http") && !val.url) {
      ctx.addIssue({
        code: "custom",
        path: ["url"],
        message: `${val.kind} server connection requires url`,
      });
    }
    if (val.kind === "ssh" && !val.ssh) {
      ctx.addIssue({
        code: "custom",
        path: ["ssh"],
        message: "ssh server connection requires ssh configuration",
      });
    }
    if (val.kind === "wsl" && !val.wsl) {
      ctx.addIssue({
        code: "custom",
        path: ["wsl"],
        message: "wsl server connection requires wsl configuration",
      });
    }
  });
export type CreateServerConnectionRequest = z.infer<typeof CreateServerConnectionRequest>;

/** Request payload to update a Desktop ServerConnection. */
export const UpdateServerConnectionRequest = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  url: z.string().url().nullable().optional(),
  ssh: SshServerConnectionConfig.nullable().optional(),
  wsl: WslServerConnectionConfig.nullable().optional(),
  terminalShell: TerminalShellPreference.optional(),
  credential: z.string().min(1).nullable().optional(),
});
export type UpdateServerConnectionRequest = z.infer<typeof UpdateServerConnectionRequest>;
