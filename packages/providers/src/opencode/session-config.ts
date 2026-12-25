import type { ReasoningEffort } from "@agent-rishi/contracts";
import type { ResolvedCommand } from "../util/exec";

/** What the adapter gives every OpenCode session. */
export interface OpenCodeSessionConfig {
  executable: ResolvedCommand;
  /** Directory of the env-guard plugin (`guardPluginDir()`); none in some tests. */
  pluginDir?: string;
  /** Reasoning efforts a model (Agent Rishi id) offers, from the model list. */
  modelEfforts?: (model: string | undefined) => readonly ReasoningEffort[] | undefined;
  /** Context window of a model (Agent Rishi id), from the model list. */
  contextWindow?: (model: string | undefined) => number | undefined;
  interruptTimeoutMs?: number;
  startTimeoutMs?: number;
}
