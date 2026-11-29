import { hideFragments, hideValues, type NewEvent, redactDeep } from "@agent-rishi/contracts";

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

/** One event with every known value hidden; the same event when there was none. */
export function redactEvent(event: NewEvent, values: readonly string[]): NewEvent {
  if (values.length === 0) return event;
  let payload = redactDeep(event.payload as unknown, (s) => hideValues(s, values));
  if (event.type === "agent.item.delta") {
    const { delta } = payload as { delta: Record<string, unknown> };
    const field = delta.type === "tool_input" ? "partialJson" : "text";
    const chunk = delta[field];
    if (typeof chunk === "string") {
      const hidden = hideFragments(chunk, values);
      if (hidden !== chunk) {
        payload = { ...(payload as object), delta: { ...delta, [field]: hidden } };
      }
    }
  }
  return payload === event.payload ? event : ({ ...event, payload } as NewEvent);
}
