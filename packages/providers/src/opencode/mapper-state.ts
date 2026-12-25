import type { Item } from "@agent-rishi/contracts";

/** Running compactions' notice ids, by OpenCode session: the outcome replaces "compacting". */
export class Compactions {
  private readonly ids = new Map<string, string>();

  /** The id of a compaction's notice, shared by its outcome (`ended`). */
  started(session: string, inputID: string | undefined): string {
    const id = `compaction-${inputID ?? `${session}-${Date.now().toString(36)}`}`;
    this.ids.set(session, id);
    return id;
  }

  /** The notice id of the session's running compaction, if it showed one. */
  ended(session: string): string | undefined {
    const id = this.ids.get(session);
    this.ids.delete(session);
    return id;
  }
}

/** Call ids are the model provider's, so a subagent's may repeat one of its parent's. */
export const toolKey = (session: string, callId: string) => `${session}\0${callId}`;

/** The text streamed so far into an open message or reasoning item. */
export function streamedText(item: Item): string {
  return item.kind === "assistant_message" || item.kind === "reasoning" ? item.text : "";
}
