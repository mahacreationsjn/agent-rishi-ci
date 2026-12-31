import { executableFingerprint } from "../freshness";
import { type ResolvedCommand, type RunResult, runCommand } from "../util/exec";

export interface ConfirmSelfUpdateOptions {
  timeoutMs?: number;
  /** Override command execution (tests). */
  run?: (exe: ResolvedCommand, args: readonly string[], timeoutMs: number) => Promise<RunResult>;
  /** Override fingerprint calculation (tests). */
  fingerprint?: (exe: ResolvedCommand) => string | undefined;
}

const helpCache = new Map<string, boolean>();

/** Forget cached `--help` confirmations (tests, and after an update). */
export function clearSelfUpdateHelpCache(): void {
  helpCache.clear();
}

/**
 * True when help output lists `subcommand` as a command (not merely mentioned in prose).
 * Matches lines such as:
 *   `  update          Update to the latest version`
 *   `  upgrade [opts]  Upgrade opencode`
 *   `Usage: claude update`
 */
export function helpListsSubcommand(output: string, subcommand: string): boolean {
  const escaped = subcommand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const entryRe = new RegExp(`^\\s{0,6}(?:[-*•]\\s+)?${escaped}(?:\\s|$|\\[|:|,)`, "i");
  const usageRe = new RegExp(`\\busage:[^\\r\\n]*\\b${escaped}\\b`, "i");
  // Strip ANSI colour codes before matching.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI escape codes from CLI help.
  const plain = output.replace(/\x1b\[[0-9;]*m/g, "");
  for (const line of plain.split(/\r?\n/)) {
    if (entryRe.test(line) || usageRe.test(line)) return true;
  }
  return false;
}

/**
 * Confirm through the CLI's own `--help` output that `subcommand` exists before ever invoking
 * it. Cached per executable fingerprint (`file|mtimeMs|size`). Never throws.
 */
export async function confirmSelfUpdate(
  exe: ResolvedCommand,
  subcommand: string,
  opts: ConfirmSelfUpdateOptions = {},
): Promise<boolean> {
  if (!/^[a-z][a-z0-9-]*$/.test(subcommand)) return false;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const run = opts.run ?? ((cmd, args, ms) => runCommand(cmd, args, { timeoutMs: ms }));
  const fp = (opts.fingerprint ?? executableFingerprint)(exe);
  const cacheKey = fp ? `${fp}\n${subcommand}` : undefined;
  if (cacheKey !== undefined) {
    const hit = helpCache.get(cacheKey);
    if (hit !== undefined) return hit;
  }

  let confirmed = false;
  try {
    const topHelp = await run(exe, ["--help"], timeoutMs);
    if (!topHelp.error && !topHelp.timedOut && topHelp.code === 0) {
      confirmed = helpListsSubcommand(`${topHelp.stdout}\n${topHelp.stderr}`, subcommand);
    }
    if (!confirmed) {
      const subHelp = await run(exe, [subcommand, "--help"], timeoutMs);
      if (!subHelp.error && !subHelp.timedOut && subHelp.code === 0) {
        confirmed = helpListsSubcommand(`${subHelp.stdout}\n${subHelp.stderr}`, subcommand);
      }
    }
  } catch {
    confirmed = false;
  }

  if (cacheKey !== undefined) helpCache.set(cacheKey, confirmed);
  return confirmed;
}
