/** Characters that show as nothing, or turn the text around them. */
const UNSEEN = /[\p{Cc}\p{Cf}\u2028\u2029\u115F\u1160\u3164\uFFA0]/gu;
/** Joiners, which Telugu, Persian and other scripts, and emoji, are written with. */
const JOINER = /[\u200C\u200D]/;

/**
 * `text` with its unseen characters written out (`\u{202E}`), and whether it had any: what is read
 * could otherwise differ from what runs.
 */
export function visibleText(text: string): { text: string; odd: boolean } {
  const shown = text.replace(UNSEEN, (c, at: number) => {
    if (c === "\n" || c === "\t" || (c === "\r" && text[at + 1] === "\n")) return c;
    if (JOINER.test(c) && (text.charCodeAt(at - 1) || 0) > 0x7f) return c;
    return `\\u{${(c.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`;
  });
  return { text: shown, odd: shown !== text };
}
