import type { AgentEvent, ItemOf } from "@agent-rishi/contracts";
import { todosOf } from "./items";
import type { ThreadCtx } from "./subagents";

/** OpenCode's `todowrite` lists: one `todo_list` item per thread and turn, updated in place. */
export class OpenCodeTodos {
  private readonly lists = new Map<string, { ctx: ThreadCtx; item: ItemOf<"todo_list"> }>();

  constructor(private readonly emit: (event: AgentEvent) => void) {}

  update(ctx: ThreadCtx, input: Record<string, unknown>): void {
    const todos = todosOf(input);
    if (!todos) return;
    const list = this.lists.get(ctx.threadId);
    if (list) {
      list.item = { ...list.item, todos };
      this.emit({ type: "item.updated", ...list.ctx, item: list.item });
      return;
    }
    const item: ItemOf<"todo_list"> = {
      id: `todos-${ctx.turnId}`,
      kind: "todo_list",
      status: "in_progress",
      todos,
    };
    this.lists.set(ctx.threadId, { ctx, item });
    this.emit({ type: "item.started", ...ctx, item });
  }

  /** The thread's turn ended. */
  close(threadId: string, ok: boolean): void {
    const list = this.lists.get(threadId);
    if (!list) return;
    this.lists.delete(threadId);
    this.emit({
      type: "item.completed",
      ...list.ctx,
      item: { ...list.item, status: ok ? "completed" : "cancelled" },
    });
  }
}
