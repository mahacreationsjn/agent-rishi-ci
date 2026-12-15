import type { SubagentTracker } from "./subagents";

/**
 * `Query.interrupt` as the SDK implements it: `cancelQueued` also cancels user messages still
 * waiting in the CLI's queue (CLIs advertising `interrupt_cancel_queued_v1`; older ones ignore
 * it). The receipt lists the uuids that were cancelled.
 */
export type InterruptibleQuery = {
  interrupt(opts?: {
    cancelQueued?: boolean;
  }): Promise<{ still_queued: string[]; cancelled?: string[] } | undefined>;
};

/** Stop between turns: the subagents working on in the background. Their cards close when Claude
 * Code reports each one stopped; a task that is already over is no error. */
export async function stopBackgroundTasks(
  query: { stopTask(taskId: string): Promise<void> } | undefined,
  subagents: SubagentTracker,
): Promise<void> {
  await Promise.allSettled(subagents.backgroundTasks().map(async (id) => query?.stopTask(id)));
}
