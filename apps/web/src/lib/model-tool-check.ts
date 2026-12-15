import type { ConnectionModel, ModelToolCheck } from "@agent-rishi/contracts";

/**
 * How a connection model's tool-call check (`docs/foundation.md` §4.2) reads in the UI. A model
 * that didn't pass can still be picked; it is shown with a warning (the owner's choice).
 */

/**
 * The state in a few words, for Settings › Connections. `note` is why the model may not run a
 * session, from the provider's own list: it says more than a check that didn't pass.
 */
export function toolCheckState(
  check: ModelToolCheck | null,
  note?: string,
): {
  text: string;
  tone: "done" | "warn" | "muted";
} {
  if (note && check?.result !== "passed") return { text: note, tone: "warn" };
  if (!check) return { text: "Not checked", tone: "muted" };
  if (check.result === "passed") return { text: "Passed the tool-call check", tone: "done" };
  if (check.result === "failed") return { text: "Didn't pass the tool-call check", tone: "warn" };
  return { text: `Couldn't check: ${check.message}`, tone: "muted" };
}

/** What a model picker adds to the model's name. */
export function toolCheckSuffix(check: ModelToolCheck | null): string {
  if (check?.result === "passed") return "";
  if (check?.result === "failed") return " (didn't pass the tool-call check)";
  return " (not checked yet)";
}

/** The warning under a picker whose model didn't pass, or null. */
export function toolCheckWarning(model: ConnectionModel | undefined): string | null {
  const check = model?.toolCheck;
  if (check?.result !== "failed") return null;
  return `${model?.id} didn't pass the tool-call check (${model?.note ?? check.message}), so an agent's tool calls on it may fail.`;
}

/**
 * Whether a session's model may be about to get a check: it has none, or the last one couldn't
 * tell, so its first start (or a model change) runs one in the background. The session's
 * picker looks again for a while (`TOOL_CHECK_POLL_FOR_MS`).
 */
export function toolCheckPending(model: ConnectionModel | undefined): boolean {
  return !!model && (model.toolCheck === null || model.toolCheck.result === "error");
}

/** How often a picker waiting for a check looks again. */
export const TOOL_CHECK_POLL_MS = 10_000;
/** How long it keeps looking after the picker opens or the model changes. */
export const TOOL_CHECK_POLL_FOR_MS = 3 * 60_000;
