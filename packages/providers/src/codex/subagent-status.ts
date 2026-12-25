import type { ItemStatus } from "@agent-rishi/contracts";
import { shorten } from "../util/text";
import type { CollabItem } from "./collab";
import type { CollabAgentState, CollabAgentStatus } from "./protocol/v2";
import type { TurnOutcome } from "./thread-mapper";

/** Calls that give an agent more work. */
export const CONTINUES: ReadonlySet<string> = new Set([
  "resumeAgent",
  "sendInput",
  "sendMessage",
  "followupTask",
]);

/** What a spawn call says of its agent, for the card. */
export function spawnDetails(item: CollabItem): { description?: string; prompt?: string } {
  if (!item.prompt) return {};
  return { description: shorten(item.prompt, 60), prompt: item.prompt };
}

export function statusOf(outcome: TurnOutcome): ItemStatus {
  return outcome.type === "completed"
    ? "completed"
    : outcome.type === "failed"
      ? "failed"
      : "cancelled";
}

const AGENT_STATUS: Partial<Record<CollabAgentStatus, ItemStatus>> = {
  completed: "completed",
  errored: "failed",
  notFound: "failed",
};

export function agentStatusOf(state: CollabAgentState): ItemStatus {
  return AGENT_STATUS[state.status] ?? "cancelled";
}
