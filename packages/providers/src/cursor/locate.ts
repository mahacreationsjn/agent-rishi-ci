import type { BrokenExecutable } from "@agent-rishi/contracts";
import { type ResolvedCommand, runCommand } from "../util/exec";
import type { Validation } from "../util/locate";

/**
 * Names Grok Build and the old Cursor CLI install, most specific first: `grok`, `cursor-agent`,
 * then `agent`. `grok` and `agent` are common words, so a copy is only used when its `--version`
 * matches Grok Build's unified banner (`parseGrokBuildVersion`) or old Cursor's dated build
 * (`isCursorVersion`); nothing else is ever run on it.
 */
export const CURSOR_COMMANDS = ["grok", "cursor-agent", "agent"] as const;

/** Whether a detected binary is the new Grok Build CLI or the old dated Cursor CLI. */
export type CursorCliKind = "grok" | "cursor";

/** Why a working `grok` or `agent` was passed over: it is another program. Never reported as broken. */
export const NOT_CURSOR = "is not the Grok Build or Cursor CLI";

/** Cursor's old CLI versions are dated builds: `2026.10.22-1a2b3c4`. */
export function isCursorVersion(version: string | null | undefined): boolean {
  return !!version && /^20\d{2}\.\d{1,2}\.\d{1,2}(?:[-.][\w.-]+)?$/.test(version.trim());
}

/**
 * Grok Build's `--version` output: `grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]`.
 * Returns the semver (`2.0.31`) when the full unified banner matches, else null.
 */
export function parseGrokBuildVersion(output: string | null | undefined): string | null {
  if (!output) return null;
  const match = /^grok\s+(\d+\.\d+\.\d+(?:-[\w.]+)?)\s+\([^)]+\)\s+\[unified\]/im.exec(output);
  return match?.[1] ?? null;
}

/** Infer the CLI kind from a version returned by `findCursor` / `cursorOnly`. */
export function cursorKindOfVersion(version: string | null | undefined): CursorCliKind | null {
  if (!version) return null;
  if (isCursorVersion(version)) return "cursor";
  return /^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(version.trim()) ? "grok" : null;
}

/** Validate raw `--version` output against Grok Build's banner or Cursor's dated build. */
export function validateCursorOutput(output: string): Validation {
  const grok = parseGrokBuildVersion(output);
  if (grok) return { ok: true, version: grok };
  const line = output.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (isCursorVersion(line)) return { ok: true, version: line };
  return { ok: false, reason: NOT_CURSOR };
}

/**
 * A `--version` check that accepts only Grok Build or the old Cursor CLI, so the look-up moves on
 * past another program called `grok` or `agent` earlier on PATH. Reads the full `--version` output
 * so unrelated programs printing a bare semver are never mistaken for Grok Build.
 */
export function cursorOnly(timeoutMs?: number): (command: ResolvedCommand) => Promise<Validation> {
  return async (command) => {
    const run = await runCommand(command, ["--version"], { timeoutMs: timeoutMs ?? 8_000 });
    if (run.error) return { ok: false, reason: `could not be started (${run.error.message})` };
    if (run.timedOut) {
      return {
        ok: false,
        reason: `did not answer \`--version\` within ${Math.round((timeoutMs ?? 8_000) / 1000)}s`,
        retry: true,
      };
    }
    if (run.code !== 0) {
      const why = (run.stderr.trim() || run.stdout.trim()).split(/\r?\n/)[0] ?? "";
      return {
        ok: false,
        reason: `exited with code ${run.code} on \`--version\`${why ? ` (${why.slice(0, 160)})` : ""}`,
      };
    }
    return validateCursorOutput(`${run.stdout}\n${run.stderr}`);
  };
}

/** Broken copies worth reporting: other programs called `grok` or `agent` are not installs. */
export function cursorBroken(broken: readonly BrokenExecutable[]): BrokenExecutable[] {
  return broken.filter((b) => b.reason !== NOT_CURSOR);
}
