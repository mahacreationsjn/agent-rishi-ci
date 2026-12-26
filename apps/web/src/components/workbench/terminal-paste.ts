/**
 * Pasted text as a terminal may take it: without the control characters that a page can hide in
 * what is copied. `ESC[201~` would end a marked paste early, and its next line would run.
 */
export function pastedText(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: they are what is taken out.
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
}

/** `text` without its last line ends: the user presses Enter for what the shell would run at once. */
export const withoutEnter = (text: string): string => text.replace(/[\r\n]+$/, "");

/** Whether the shell runs lines of `text` as it arrives: it isn't told that they are pasted. */
export const runsAtOnce = (text: string, bracketed: boolean): boolean =>
  !bracketed && /[\r\n]/.test(withoutEnter(text));
