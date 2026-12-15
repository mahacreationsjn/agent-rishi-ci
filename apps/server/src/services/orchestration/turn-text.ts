import type { UserInput } from "@agent-rishi/contracts";

/** The fixed words Agent Rishi puts around a role session's turns (§8.2). */

export const WAKE_TEXT =
  "Automatic wake-up for the updates above. Act on anything that needs it; otherwise reply in one short line.";

/** The end of an `ask_pm` question. */
export const ASK_ENDING =
  "Answer in your final message of this turn: it is returned to the orchestrator directly.";

const ASK_HEAD = /^(?:Question|Status probe) from the orchestrator \(ask [0-9a-f]{8}\):/;

/** A turn's text without those words: what it is about. */
export function ownWords(text: string): string {
  return text.replace(ASK_HEAD, "").replace(ASK_ENDING, "").replace(WAKE_TEXT, "").trim();
}

/**
 * An orchestrator message to a PM, marked when it passes on the user's own request (a turn the
 * user started), so the PM's turn carries the user's authority (`LoopGuard.turnStarted`).
 */
export function relayed(input: UserInput, forUser: boolean): UserInput {
  return forUser ? { ...input, relayedForUser: true } : input;
}
