import type { AcpLastMessage, AcpTurnOutcome } from "../acp/errors";

/**
 * The quota notice Antigravity CLI emits as an ordinary `agent_message_chunk` before ending the
 * prompt with `stopReason: "end_turn"`, e.g.:
 * `⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h36m58s.`
 *
 * Because ACP carries no separate error or system-notice flag for this message, detection rests
 * on three structural checks:
 * 1. It is the very last thing emitted in the turn (no tool call, reasoning or text after it).
 * 2. The final non-empty line of the assistant message (whether emitted in one chunk or streamed
 *    across several) matches the exact CLI sentence.
 * 3. When earlier assistant text precedes it in the same message (a partial answer cut off by
 *    the limit), the notice starts on its own line and is not inside a code fence or after a
 *    quote/intro marker (`:`, `>`, `"`, `'`, `` ` ``, `“`, `‘`).
 */
const QUOTA_NOTICE =
  /^(?:⚠\uFE0F?\s+)?Individual quota reached\. Please upgrade your subscription to increase your limits\.(?:\s+Resets in ([^.\n]+)\.)?$/;

const RESET_DURATION = /^(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?$/i;
const FENCE = /(?:^|\n)[ \t]*(?:```|~~~)/g;
const INTRO_OR_QUOTE = /[:>"'`“‘]$/;

/** Parse a countdown such as `"1h36m58s"`, `"45m"` or `"30s"` into milliseconds. */
export function parseAgyResetDurationMs(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const match = RESET_DURATION.exec(raw.trim());
  if (!match) return undefined;
  const [, h, m, s] = match;
  if (!h && !m && !s) return undefined;
  const totalSeconds = Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(s ?? 0);
  return totalSeconds > 0 ? totalSeconds * 1000 : undefined;
}

/** True when `prefix` leaves the preceding text inside an open fenced code block. */
function inCodeFence(prefix: string): boolean {
  const count = prefix.match(FENCE)?.length ?? 0;
  return count % 2 === 1;
}

/**
 * Return a `usage_limit` turn failure when `last` ends with Antigravity CLI's own quota notice,
 * or `undefined` otherwise (including when an agent quotes the sentence in prose or code).
 */
export function agyQuotaOutcome(
  last: AcpLastMessage,
  now = Date.now(),
): AcpTurnOutcome | undefined {
  const text = last.text.trimEnd();
  const newline = text.lastIndexOf("\n");
  const notice = (newline === -1 ? text : text.slice(newline + 1)).trim();
  const match = QUOTA_NOTICE.exec(notice);
  if (!match) return undefined;

  const prefix = newline === -1 ? "" : text.slice(0, newline + 1);
  if (prefix.trim() !== "") {
    if (inCodeFence(prefix) || INTRO_OR_QUOTE.test(prefix.trimEnd())) {
      return undefined;
    }
  }

  const resetMs = parseAgyResetDurationMs(match[1]);
  const retryAt = resetMs !== undefined ? new Date(now + resetMs).toISOString() : undefined;
  return {
    type: "failed",
    code: "usage_limit",
    kind: "usage_limit",
    retryable: true,
    message: notice,
    ...(retryAt ? { retryAt } : {}),
  };
}
