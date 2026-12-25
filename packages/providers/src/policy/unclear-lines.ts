/** What the walks of `./unclear` share: how they say that a line can't be read for sure. */

/** Thrown for a line that can't be read for sure. */
export class Unclear extends Error {
  refused = false;
}
/** Thrown for a line PowerShell doesn't run at all (`<<`), so it hides nothing there. */
export class Invalid extends Error {}

export function unclear(what: string): never {
  throw new Unclear(`Has ${what}, so what it runs can't be read for sure`);
}

/** `unclear`, for a line its shell doesn't run. */
export function refused(what: string): never {
  const error = new Unclear(`Has ${what}, so what it runs can't be read for sure`);
  error.refused = true;
  throw error;
}

export const NEVER_CLOSED = "a quote that is never closed";

/** Control characters: no command needs one, and shells and terminals treat them differently. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: they are what is looked for
export const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
