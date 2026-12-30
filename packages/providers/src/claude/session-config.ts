import type { Query } from "@anthropic-ai/claude-agent-sdk";
import type { ResolvedCommand } from "../util/exec";
import type { ClaudeSdkModule } from "./sdk";

/** What the adapter gives a Claude session beside its options. */
export interface ClaudeSessionConfig {
  executable: ResolvedCommand;
  /** Called with the CLI's model list once a session is initialized. */
  onModels?: (models: Awaited<ReturnType<Query["supportedModels"]>>) => void;
  /** The SDK's `query()`, loaded by the adapter (installed on demand in the published build). */
  query: ClaudeSdkModule["query"];
  /** The SDK's transcript reader for subagents, for their final token counts (§7.3). */
  getSubagentMessages?: ClaudeSdkModule["getSubagentMessages"];
  /** How long to wait for the CLI to confirm an interrupt before forcing the turn closed. */
  interruptTimeoutMs?: number;
  /** Claude's notes folders (plans, auto-memory); found from the user's settings by default. */
  notesRoots?: readonly string[];
}
