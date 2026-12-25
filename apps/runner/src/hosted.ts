import { hideCut, type RunnerSessionInfo } from "@agent-rishi/contracts";
import type { ProviderSession } from "@agent-rishi/providers";
import type { OperationReceipts } from "./receipts";

export interface Hosted {
  providerId: string;
  session: ProviderSession;
  state: RunnerSessionInfo["state"];
  rootThreadId: string | undefined;
  cwd: string;
  sandboxed: boolean;
  checkpoints: boolean;
  /** Serializes checkpoint writes for this session. */
  checkpointChain: Promise<void>;
  /** Serializes changes of its settings. */
  configChain: Promise<void>;
  /** Why the session is closing, reported with its exit event. */
  closeReason?: "stopped" | "runner_exit";
  /** A running turn was interrupted by a drain: report it as a runner restart. */
  drainInterrupted: boolean;
  /** A root turn was running when the runner started closing the session. */
  turnCutOff: boolean;
  /** `compact` asked for a compaction: the next root turn to start is it (`kind: "compact"`). */
  compactPending?: boolean;
  /** The root turn compacting the conversation now, if one is. */
  compactTurnId?: string;
  /** On an API-key connection: the models it lists, which its model is reported and changed as. */
  connectionModels?: string[];
}

export interface SessionHostOptions {
  log?: (message: string) => void;
  receipts?: OperationReceipts;
}

/**
 * `error` with `values` hidden in its message (and stack), keeping its class and code: the
 * runner answers a failed command with the message, which reaches the server's logs and the
 * browser.
 */
export function hiddenError(error: unknown, values: readonly string[]): unknown {
  if (!(error instanceof Error)) return new Error(hideCut(String(error), values));
  error.message = hideCut(error.message, values);
  if (error.stack) error.stack = hideCut(error.stack, values);
  return error;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Resolves once the pending microtasks have run, so a session's pump has handled every event
 * its provider had already emitted (the pump's loop never waits on anything else).
 */
export function pumped(): Promise<void> {
  return new Promise((r) => setImmediate(r));
}
