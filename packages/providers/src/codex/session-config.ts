import type { ReasoningEffort } from "@agent-rishi/contracts";
import type { ResolvedCommand } from "../util/exec";
import type { Model } from "./protocol/v2";

/** What the adapter gives every Codex session. */
export interface CodexSessionConfig {
  executable: ResolvedCommand;
  onModels?: (models: Model[]) => void;
  /** Reasoning efforts a model lists (from `model/list`), when known. */
  modelEfforts?: (model: string) => readonly ReasoningEffort[] | undefined;
  interruptTimeoutMs?: number;
  /** How long archiving the thread may take before the session moves on (`ARCHIVE_TIMEOUT_MS`). */
  archiveTimeoutMs?: number;
  /** How long `compact` waits for Codex to start its compaction turn (default 10 s). */
  turnStartTimeoutMs?: number;
}
