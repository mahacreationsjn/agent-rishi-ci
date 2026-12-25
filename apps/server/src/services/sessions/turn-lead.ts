import { type Item, WAKE_TEXT } from "@agent-rishi/contracts";

/**
 * Whether the user's own message started a turn, by its items: not another sender's, nor Agent
 * Rishi's wake-up for notices, which can hold what strangers wrote.
 */
export function startedByUser(turn: readonly Item[]): boolean {
  const first = turn.find((item) => item.kind === "user_message");
  if (first?.kind !== "user_message" || first.input.from) return false;
  return !first.input.text.trimEnd().endsWith(WAKE_TEXT);
}
