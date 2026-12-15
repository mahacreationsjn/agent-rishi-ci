/**
 * A model that waits for work by asking for the status again and again fills its context with
 * copies of one digest (seen: 120 in eight minutes, until the conversation no longer fitted the
 * model). The work's end comes to it as a message anyway, so asking again soon gets one line.
 */
const WHOLE_AGAIN_AFTER_MS = 2 * 60_000;

/** The last whole status each session got, per orchestration service (tests run several). */
const given = new WeakMap<object, Map<string, { key: string; at: number }>>();

/**
 * Seconds since `sessionId` was given this very status whole, when that was under two minutes
 * ago; null when it should get it whole (kept as given now). `key` is the status without the
 * time passing in it.
 */
export function unchangedSince(
  owner: object,
  sessionId: string | null | undefined,
  key: string,
  now = Date.now(),
): number | null {
  if (!sessionId) return null;
  const sessions = given.get(owner) ?? new Map<string, { key: string; at: number }>();
  given.set(owner, sessions);
  const last = sessions.get(sessionId);
  if (last && last.key === key && now - last.at < WHOLE_AGAIN_AFTER_MS) {
    return Math.round((now - last.at) / 1000);
  }
  sessions.set(sessionId, { key, at: now });
  return null;
}

/** The status, or one line when the session was just given the same. */
export function statusOnce(
  owner: object,
  sessionId: string | null | undefined,
  render: (now: number) => string,
): string {
  const seconds = unchangedSince(owner, sessionId, render(0));
  if (seconds === null) return render(Date.now());
  return `Nothing has changed since you asked ${seconds} s ago. Don't wait by asking again: you get a message when work finishes, fails or needs an answer. End your turn now; if the user is waiting, tell them in one line what is running.`;
}
