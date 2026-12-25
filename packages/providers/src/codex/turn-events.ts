import type { AgentEvent, UserInput } from "@agent-rishi/contracts";
import { changedPaths } from "./items";
import type { ServerNotification } from "./protocol";

/** Warnings from opening the thread. A notice needs a turn, so they wait for the next one. */
export class PendingNotices {
  private readonly waiting: { message: string; code: string }[] = [];

  get any(): boolean {
    return this.waiting.length > 0;
  }

  add(message: string, code = "resume_failed"): void {
    this.waiting.push({ message, code });
  }

  /** The waiting warnings as items of a turn that starts; they are shown once. */
  take(threadId: string, turnId: string): AgentEvent[] {
    return this.waiting.splice(0).map(({ message, code }) => ({
      type: "item.completed",
      threadId,
      turnId,
      item: {
        id: `${code === "resume_failed" ? "resume" : code}-${turnId}`,
        kind: "notice",
        status: "completed",
        level: "warning",
        code,
        message,
      },
    }));
  }
}

/** The files of each patch, for its approval: every path it named, also when it changed since. */
export class PatchPaths {
  private readonly byItem = new Map<string, string[]>();

  note(n: ServerNotification): void {
    if (n.method === "item/started" && n.params.item.type === "fileChange") {
      this.byItem.set(n.params.item.id, changedPaths(n.params.item.changes));
    } else if (n.method === "item/fileChange/patchUpdated") {
      const { itemId, changes } = n.params;
      const before = this.byItem.get(itemId) ?? [];
      this.byItem.set(itemId, [...new Set([...before, ...changedPaths(changes)])]);
    }
  }

  readonly of = (itemId: string): string[] | undefined => this.byItem.get(itemId);
}

/** The user's message in a turn that ended before Codex had it. */
export const unsentMessage = (threadId: string, turnId: string, input: UserInput): AgentEvent => ({
  type: "item.completed",
  threadId,
  turnId,
  item: { id: `user-${turnId}`, kind: "user_message", status: "completed", input },
});
