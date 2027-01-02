import type { ProviderId } from "@agent-rishi/contracts";

/**
 * Fixed, audited update spec for one built-in agent CLI. Nothing from a project, agent or remote
 * runner can alter these package names, subcommands, or Homebrew formulas.
 */
export interface CliUpdateSpec {
  readonly providerId: ProviderId;
  readonly displayName: string;
  /** Command names the CLI may install under. */
  readonly binaries: readonly string[];
  /** Official npm package name when the CLI is published on npm (null when none is documented). */
  readonly npmPackage: string | null;
  /**
   * Fixed subcommand for the CLI's own updater (confirmed through `--help` before it is run).
   * Null when the CLI has no self-update command.
   */
  readonly selfUpdateSubcommand: string | null;
  /** Official Homebrew formula name for reporting manual `brew upgrade <formula>` commands. */
  readonly brewFormula: string | null;
  /** Whether we can ask an official registry for a newer version. */
  readonly canCheckLatest: boolean;
}

export const CLI_UPDATE_SPECS = {
  claude: {
    providerId: "claude",
    displayName: "Claude Code",
    binaries: ["claude"],
    npmPackage: "@anthropic-ai/claude-code",
    selfUpdateSubcommand: "update",
    brewFormula: "claude-code",
    canCheckLatest: true,
  },
  codex: {
    providerId: "codex",
    displayName: "Codex",
    binaries: ["codex"],
    npmPackage: "@openai/codex",
    selfUpdateSubcommand: "update",
    brewFormula: "codex",
    canCheckLatest: true,
  },
  opencode: {
    providerId: "opencode",
    displayName: "OpenCode",
    binaries: ["opencode"],
    npmPackage: "@opencode/cli",
    selfUpdateSubcommand: "upgrade",
    brewFormula: "opencode",
    canCheckLatest: true,
  },
  gemini: {
    providerId: "gemini",
    displayName: "Gemini CLI",
    binaries: ["gemini"],
    npmPackage: "@google/gemini-cli",
    selfUpdateSubcommand: null,
    brewFormula: "gemini-cli",
    canCheckLatest: true,
  },
  antigravity: {
    providerId: "antigravity",
    displayName: "Antigravity CLI",
    binaries: ["agy"],
    npmPackage: null,
    selfUpdateSubcommand: "update",
    brewFormula: null,
    canCheckLatest: false,
  },
  cursor: {
    providerId: "cursor",
    displayName: "Grok Build (formerly Cursor)",
    binaries: ["grok", "cursor-agent", "agent"],
    npmPackage: null,
    selfUpdateSubcommand: "update",
    brewFormula: null,
    canCheckLatest: false,
  },
  // Fake provider is never checked or updated externally.
  fake: {
    providerId: "fake",
    displayName: "Fake",
    binaries: [],
    npmPackage: null,
    selfUpdateSubcommand: null,
    brewFormula: null,
    canCheckLatest: false,
  },
} satisfies Record<ProviderId, CliUpdateSpec>;

export const REAL_CLI_PROVIDER_IDS = [
  "claude",
  "codex",
  "opencode",
  "gemini",
  "antigravity",
  "cursor",
] as const satisfies readonly ProviderId[];

export function cliUpdateSpec(providerId: string): CliUpdateSpec | undefined {
  if (!(REAL_CLI_PROVIDER_IDS as readonly string[]).includes(providerId)) return undefined;
  return (CLI_UPDATE_SPECS as Record<string, CliUpdateSpec>)[providerId];
}
