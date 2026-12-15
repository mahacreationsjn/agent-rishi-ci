import { z } from "zod";

/** `Settings.sessions`: what Agent Rishi does by itself for sessions. */
export const SessionsSettings = z.object({
  /**
   * Tell the session that owns a pull request when its checks fail, a reviewer requests
   * changes or it gets merge conflicts (once per head commit, at most a few rounds per PR).
   */
  prFeedback: z.boolean().default(true),
  /**
   * Continue an agent session by itself after a turn fails for a passing reason: an
   * overloaded API or dropped connection (after 20 s, 90 s and 5 min, then it gives up) or
   * a usage limit (a minute after it resets). Off: such a turn fails the session as before.
   */
  autoRetry: z.boolean().default(true),
  /**
   * Compact a session's conversation before its next message when its context is nearly full
   * (72%), where the provider can compact on demand. The orchestrator's and PMs' too.
   */
  compactWhenFull: z.boolean().default(true),
});
export type SessionsSettings = z.infer<typeof SessionsSettings>;
