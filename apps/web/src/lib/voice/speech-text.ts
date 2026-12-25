import type { QuietHours, Settings } from "@agent-rishi/contracts";

/**
 * Turn an assistant's markdown into something pleasant to hear (§11.3): code blocks and
 * markdown syntax are removed and links keep their text. `maxSentences` optionally keeps only
 * the leading sentences; read-aloud shortens with the utility model's TL;DR instead.
 */
export function stripForSpeech(markdown: string, maxSentences = Infinity): string {
  // Far more than is read out. The text is an agent's, so it can be anything: every part of a
  // pattern is short, or a long run of brackets or lines would be read again from each of them.
  let text = markdown
    .slice(0, 40_000)
    .split("```")
    .filter((_, i) => i % 2 === 0)
    .join(" ")
    .replace(/`([^`\n]{1,500})`/g, "$1")
    .replace(/!\[[^\][]{0,500}\]\([^()\n]{0,1000}\)/g, " ")
    .replace(/\[([^\][]{1,500})\]\([^()\n]{0,1000}\)/g, "$1")
    .replace(/^[ \t]{0,40}\|[^\n]*$/gm, " ")
    .replace(/^#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]{0,40}[-*+][ \t]+/gm, "")
    .replace(/^[ \t]{0,40}\d{1,9}\.[ \t]+/gm, "")
    .replace(/^[ \t]{0,40}>[ \t]?/gm, "")
    .replace(/(\*\*|__)([^\n]{1,500}?)\1/g, "$2")
    .replace(/(\*|_)([^\n]{1,500}?)\1/g, "$2")
    .replace(/~~([^\n]{1,500}?)~~/g, "$1")
    .replace(/<[^<>]{1,500}>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const sentences = text.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) ?? [];
  if (sentences.length > maxSentences) text = sentences.slice(0, maxSentences).join("").trim();
  return text;
}

function minutes(hhmm: string): number {
  const [h = "0", m = "0"] = hhmm.split(":");
  return Number(h) * 60 + Number(m);
}

/** True when `now` falls inside the quiet-hours window (handles windows across midnight). */
export function inQuietHours(quiet: QuietHours | null, now: Date): boolean {
  if (!quiet) return false;
  const start = minutes(quiet.start);
  const end = minutes(quiet.end);
  const current = now.getHours() * 60 + now.getMinutes();
  return start <= end ? current >= start && current < end : current >= start || current < end;
}

/** Whether a finished turn should be read aloud right now. */
export function shouldReadAloud(
  settings: Settings,
  ctx: { now: Date; focused: boolean; sessionMuted?: boolean },
): boolean {
  const ra = settings.voice.readAloud;
  if (!ra.enabled || ctx.sessionMuted) return false;
  if (ra.onlyWhenUnfocused && ctx.focused) return false;
  return !inQuietHours(ra.quietHours, ctx.now);
}
