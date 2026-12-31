import type { OneShotUsage, Usage } from "@agent-rishi/contracts";

/** A one-shot request to the utility model (§7.4): no tools, no session, text in, text out. */
export interface OneShotRequest {
  prompt: string;
  /** Provider model id; each provider picks a small default when omitted. */
  model?: string;
  /** System prompt replacing the provider's coding-agent prompt. */
  system?: string;
  /** Default 60s. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** A one-shot's answer, with what it used where the CLI reported it (§7.4). */
export interface OneShotAnswer {
  text: string;
  /** The model that answered, when the CLI named it. */
  model?: string;
  /** Absent when the CLI reported no counts: never an estimate, never 0. */
  usage?: OneShotUsage;
}

/** A one-shot that failed after its CLI reported what it used: that still counts. */
export class OneShotError extends Error {
  constructor(
    message: string,
    readonly usage: OneShotUsage | undefined,
    readonly model?: string,
  ) {
    super(message);
    this.name = "OneShotError";
  }
}

/** The fields of `usage` that were reported, or undefined when none was. */
export function oneShotUsage(usage: Usage | undefined): OneShotUsage | undefined {
  if (!usage) return undefined;
  const out: OneShotUsage = {};
  for (const key of USAGE_KEYS) {
    const value = usage[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const USAGE_KEYS = [
  "inputTokens",
  "outputTokens",
  "cachedInputTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "costUsd",
] as const;

/**
 * The utility model: small side jobs (follow-up suggestions, read-aloud summaries, session
 * titles) run through an installed provider with no tools (§7.4).
 */
export interface UtilityModel {
  readonly providerId: string;
  /** The model used when a request names none. */
  readonly defaultModel: string;
  runOneShot(request: OneShotRequest): Promise<OneShotAnswer>;
}

/** Abort signal that fires on the caller's signal or after `timeoutMs`. */
export function oneShotSignal(request: OneShotRequest): {
  signal: AbortSignal;
  dispose: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("Utility model timed out")),
    request.timeoutMs ?? 60_000,
  );
  const onAbort = () => controller.abort(request.signal?.reason);
  request.signal?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
    },
  };
}
