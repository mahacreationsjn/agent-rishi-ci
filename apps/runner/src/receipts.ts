import type { ErrorInfo } from "@agent-rishi/contracts";

/**
 * In-memory receipt of a dispatched operation on this runner process (§8, F10b). Recorded right
 * before the provider call so a lost reply or reconnect can ask `operation.status` whether the
 * operation reached the provider. Receipts stay in memory and are bounded: a runner restart
 * begins with a fresh `instanceId` and empty receipts, so the server then falls back to the
 * journal.
 */
export interface OperationReceipt {
  state: "running" | "succeeded" | "failed";
  resumeToken?: string | null;
  error?: ErrorInfo;
}

const MAX_RECEIPTS = 10_000;

export class OperationReceipts {
  private readonly entries = new Map<string, OperationReceipt>();

  get(operationId: string): OperationReceipt | undefined {
    return this.entries.get(operationId);
  }

  recordRunning(operationId: string | undefined): void {
    if (!operationId) return;
    if (this.entries.size >= MAX_RECEIPTS && !this.entries.has(operationId)) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(operationId, { state: "running" });
  }

  recordSucceeded(operationId: string | undefined, resumeToken?: string | null): void {
    if (!operationId) return;
    this.entries.set(operationId, {
      state: "succeeded",
      ...(resumeToken !== undefined ? { resumeToken } : {}),
    });
  }

  recordFailed(operationId: string | undefined, error: ErrorInfo): void {
    if (!operationId) return;
    this.entries.set(operationId, { state: "failed", error });
  }

  clear(operationId: string | undefined): void {
    if (!operationId) return;
    this.entries.delete(operationId);
  }
}
