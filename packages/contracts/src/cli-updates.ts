import { z } from "zod";
import { ProviderId, Timestamp } from "./common";

/**
 * `settings.providers.cliUpdates`:
 * - `auto`: check daily, update idle user-owned CLIs by themselves, and report what happened.
 * - `notify`: check daily and at Refresh models, report newer versions and commands (default).
 * - `off`: stop the daily check, Refresh-models background check, and automatic updates.
 *   Manual **Check now** and **Update now** still work when pressed.
 */
export const CliUpdateMode = z.enum(["auto", "notify", "off"]);
export type CliUpdateMode = z.infer<typeof CliUpdateMode>;

/**
 * Who owns an installed agent CLI binary:
 * - `user`: writable user-owned npm global or recognized native/standalone installer.
 * - `system`: managed by a system package manager (Homebrew, apt, snap, nix, Program Files, ...)
 *   or in a non-writable directory; reported with its command, never forced.
 * - `unknown`: installer could not be identified safely; reported only, never updated.
 */
export const CliOwnership = z.enum(["user", "system", "unknown"]);
export type CliOwnership = z.infer<typeof CliOwnership>;

/** How Agent Rishi can update an installed CLI copy. */
export const CliUpdateMethod = z.enum(["npm", "self", "none"]);
export type CliUpdateMethod = z.infer<typeof CliUpdateMethod>;

/** Whether a post-update verification failure proved the new version broken or was inconclusive. */
export const CliVerificationProof = z.enum(["broken", "inconclusive"]);
export type CliVerificationProof = z.infer<typeof CliVerificationProof>;

/** Current lifecycle state of one provider's CLI update entry. */
export const CliUpdateState = z.enum([
  "idle",
  "checking",
  "updating",
  "verifying",
  "unverified",
  "rolling_back",
  "updated",
  "rolled_back",
  "failed",
  "busy",
  "external",
]);
export type CliUpdateState = z.infer<typeof CliUpdateState>;

/** Who started an update attempt. */
export const CliUpdateTrigger = z.enum(["auto", "manual"]);
export type CliUpdateTrigger = z.infer<typeof CliUpdateTrigger>;

/** Outcome returned by the runner's `provider.update` command. */
export const CliUpdateOutcome = z.enum([
  "updated",
  "unverified",
  "rolled_back",
  "failed",
  "busy",
  "external",
]);
export type CliUpdateOutcome = z.infer<typeof CliUpdateOutcome>;

/** Reported CLI version on a connected WSL or SSH execution target (report-only). */
export const RemoteCliVersion = z.object({
  targetId: z.string().min(1),
  targetName: z.string().min(1),
  kind: z.enum(["wsl", "ssh"]),
  version: z.string().nullable(),
});
export type RemoteCliVersion = z.infer<typeof RemoteCliVersion>;

/** Ownership and installer inspection for one locally installed CLI. */
export const ProviderCliInspectResult = z.object({
  providerId: ProviderId,
  installed: z.boolean(),
  version: z.string().nullable(),
  executablePath: z.string().nullable(),
  ownership: CliOwnership,
  ownershipReason: z.string().nullable(),
  method: CliUpdateMethod,
  /** Human-readable fixed command to run manually, or null when none is confirmed. */
  updateCommand: z.string().nullable(),
  canAutoUpdate: z.boolean(),
  canRollback: z.boolean(),
  selfUpdateConfirmed: z.boolean(),
});
export type ProviderCliInspectResult = z.infer<typeof ProviderCliInspectResult>;

/** Result of executing `provider.update` on the runner. */
export const ProviderCliUpdateResult = z.object({
  providerId: ProviderId,
  outcome: CliUpdateOutcome,
  previousVersion: z.string().nullable(),
  version: z.string().nullable(),
  ownership: CliOwnership,
  ownershipReason: z.string().nullable().optional(),
  updateCommand: z.string().nullable().optional(),
  verified: z.boolean(),
  authOk: z.boolean().nullable(),
  modelsOk: z.boolean().nullable(),
  proof: CliVerificationProof.optional(),
  message: z.string(),
  error: z.string().nullable().optional(),
});
export type ProviderCliUpdateResult = z.infer<typeof ProviderCliUpdateResult>;

/** Per-provider CLI update status shown in Settings -> Providers. */
export const CliUpdateEntry = z.object({
  providerId: ProviderId,
  displayName: z.string(),
  installed: z.boolean(),
  currentVersion: z.string().nullable(),
  latestVersion: z.string().nullable(),
  updateAvailable: z.boolean(),
  executablePath: z.string().nullable(),
  ownership: CliOwnership,
  ownershipReason: z.string().nullable(),
  updateCommand: z.string().nullable(),
  canAutoUpdate: z.boolean(),
  canCheckLatest: z.boolean(),
  canRollback: z.boolean(),
  state: CliUpdateState,
  lastCheckedAt: Timestamp.nullable(),
  lastUpdatedAt: Timestamp.nullable(),
  verificationPending: z.boolean(),
  lastResult: z.string().nullable(),
  error: z.string().nullable(),
  skippedVersions: z.array(z.string()).default([]),
  remoteVersions: z.array(RemoteCliVersion).default([]),
});
export type CliUpdateEntry = z.infer<typeof CliUpdateEntry>;

/** `GET /api/providers/updates` response and ephemeral `cli_updates` WebSocket payload. */
export const CliUpdatesStatus = z.object({
  mode: CliUpdateMode,
  checking: z.boolean(),
  lastCheckedAt: Timestamp.nullable(),
  entries: z.array(CliUpdateEntry),
});
export type CliUpdatesStatus = z.infer<typeof CliUpdatesStatus>;

/** Runner commands for inspecting and updating local agent CLIs. */
export const ProviderCliCommands = [
  z.object({
    name: z.literal("provider.inspect"),
    providerId: ProviderId.optional(),
  }),
  z.object({
    name: z.literal("provider.update"),
    providerId: ProviderId,
    trigger: CliUpdateTrigger,
    targetVersion: z.string().min(1).optional(),
    rollbackTo: z.string().min(1).optional(),
  }),
] as const;

/** Result schemas for `ProviderCliCommands`. */
export const ProviderCliCommandResults = {
  "provider.inspect": z.object({
    items: z.array(ProviderCliInspectResult),
  }),
  "provider.update": ProviderCliUpdateResult,
};
