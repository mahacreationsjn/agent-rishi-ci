import type { Usage } from "@agent-rishi/contracts";
import { type ResolvedCommand, runCommand } from "../util/exec";
import { num, str } from "../util/text";

type RateLimit = NonNullable<Usage["rateLimits"]>[number];

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Parse the JSON output of `agy usage --json` into Agent Rishi rate-limit windows.
 * `agy usage --json` uses no quota (`num_turns: 0`, `total_tokens: 0`) and returns
 * `command.data.groups[].buckets[]`, each with `id`, `window`, `remaining_fraction` (0–1)
 * and `reset_time` (ISO-8601). Returns `undefined` for non-usage or unsuccessful output.
 */
export function parseAgyUsage(stdout: string): Usage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const root = parsed as { status?: unknown; command?: { name?: unknown; data?: unknown } };
  if (root.status !== "SUCCESS" || root.command?.name !== "usage") return undefined;
  const data = root.command.data as { groups?: unknown } | undefined;
  if (!Array.isArray(data?.groups)) return undefined;

  const windows: RateLimit[] = [];
  for (const group of data.groups) {
    if (!group || typeof group !== "object") continue;
    const buckets = (group as { buckets?: unknown }).buckets;
    if (!Array.isArray(buckets)) continue;
    for (const bucket of buckets) {
      const w = toWindow(bucket);
      if (w) windows.push(w);
    }
  }
  return windows.length > 0 ? { rateLimits: windows } : undefined;
}

function toWindow(bucket: unknown): RateLimit | undefined {
  if (!bucket || typeof bucket !== "object") return undefined;
  const rawId = str(bucket, "id");
  const windowName = str(bucket, "window");
  const remaining = num(bucket, "remaining_fraction");
  if (!rawId || remaining === undefined) return undefined;
  const clamped = Math.min(1, Math.max(0, remaining));
  const usedPercent = Math.round((1 - clamped) * 1000) / 10;
  const resetRaw = str(bucket, "reset_time");
  const resetMs = resetRaw ? Date.parse(resetRaw) : Number.NaN;
  const resetsAt = Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : undefined;
  return {
    id: normalizeWindowId(rawId, windowName),
    status: usedPercent >= 100 ? "limited" : "ok",
    usedPercent,
    ...(resetsAt ? { resetsAt } : {}),
  };
}

/**
 * Turn agy bucket ids such as `gemini-weekly` / `gemini-5h` into `<window>-<scope>`
 * (`weekly-gemini`, `5h-gemini`), matching Claude's per-model windows.
 */
function normalizeWindowId(rawId: string, windowName: string | undefined): string {
  const slug = rawId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  if (windowName && slug.endsWith(`-${windowName}`)) {
    const scope = slug.slice(0, -(windowName.length + 1));
    if (scope) return `${windowName}-${scope}`;
  }
  return slug || windowName || rawId;
}

/**
 * Ask `agy usage --json` for the account's quota windows (uses no quota).
 * Never throws: older CLIs without the subcommand or failures return `undefined`.
 */
export async function readAgyPlanUsage(
  exe: ResolvedCommand,
  opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<Usage | undefined> {
  const result = await runCommand(exe, ["usage", "--json"], {
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
  });
  if (result.error || result.timedOut || result.code !== 0) return undefined;
  return parseAgyUsage(result.stdout);
}
