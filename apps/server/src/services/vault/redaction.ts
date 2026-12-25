import {
  hideCut,
  type NewEvent,
  redactDeep,
  StreamTails,
  withEscapes,
} from "@agent-rishi/contracts";
import { hideOwnTokens, ownSecrets } from "./own-secrets";

/**
 * Keeping Vault values out of stored text (`docs/foundation.md` §3.4). The event log is
 * append-only, so a value that reached it could never be taken out again: every event is
 * redacted on its way in (`EventStore`), before it is stored, projected or sent to the UI. The
 * value hiding itself lives in `@agent-rishi/contracts` (`redact-values.ts`), shared with the
 * runner.
 */

export {
  FRAGMENT_MIN,
  hideFragments,
  hideValues,
  redactDeep,
  sortValues,
} from "@agent-rishi/contracts";

/** `text` with every known value, and Agent Rishi's own tokens, hidden. */
export const redactText = (text: string, values: readonly string[]): string =>
  hideOwnTokens(hideCut(text, withEscapes([...values, ...ownSecrets()])));

/**
 * One event with every known value, and Agent Rishi's own tokens, hidden; the same event when there
 * was none. `tails`: what the pieces of each stream before this one ended with.
 */
export function redactEvent(
  event: NewEvent,
  values: readonly string[],
  tails: StreamTails = new StreamTails(),
): NewEvent {
  const known = withEscapes([...values, ...ownSecrets()]);
  const given = streamed(event, known, tails);
  const payload = redactDeep(given.payload as unknown, (s) => hideOwnTokens(hideCut(s, known)));
  return payload === event.payload ? event : ({ ...event, payload } as NewEvent);
}

/** The event with its piece of a stream hidden, where it carries one. */
function streamed(event: NewEvent, values: readonly string[], tails: StreamTails): NewEvent {
  if (event.type === "agent.item.delta") {
    const { payload } = event as unknown as {
      payload: { turnId: string; itemId: string; delta: Record<string, unknown> };
    };
    const { delta } = payload;
    const field = delta.type === "tool_input" ? "partialJson" : "text";
    const piece = delta[field];
    if (typeof piece !== "string") return event;
    const stream = [event.sessionId, payload.turnId, payload.itemId, delta.type].join("\u0000");
    const text = tails.hide(stream, piece, values);
    if (text === piece) return event;
    return { ...event, payload: { ...payload, delta: { ...delta, [field]: text } } } as NewEvent;
  }
  if (event.type === "session.setup") {
    // A command's output comes in pieces, which its step puts together again.
    const { payload } = event;
    const { step } = payload;
    const stream = ["setup", payload.sessionId, step.command].join("\u0000");
    const output = tails.hide(stream, step.output, values);
    if (step.status !== "running") tails.end(stream);
    return output === step.output
      ? event
      : { ...event, payload: { ...payload, step: { ...step, output } } };
  }
  return event;
}
