import type { FactoryItem } from "@agent-rishi/contracts";
import type { FactoryContext } from "./context";

/** What the queue says on a pull request while it waits. */

export function note(ctx: FactoryContext, item: FactoryItem, text: string): void {
  ctx.store.updateItem(item.id, (i) => ({ ...i, note: text }));
}

/** The note of a ready PR while GitHub works out whether it still merges cleanly. */
export const SETTLING_NOTE = "Every check passed; waiting for GitHub to work out the merge";

/** Notes the queue writes on a PR it brings up to date (they stand until the new head comes). */
export const UPDATE_NOTE = /^(Re-testing against|Updating it with) /;
