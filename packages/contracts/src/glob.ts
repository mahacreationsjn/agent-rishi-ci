/**
 * Path globs, matched in time that grows with the path and the pattern, never faster: patterns come
 * from agents too, and a regular expression built from one could be made to run for hours.
 *
 * `**` is any number of folders, `*` anything but `/`, `?` one character, `[abc]` and `[a-z]` one
 * of a set, `{a,b}` either. Brackets and braces are also taken as they are written, since file names
 * have them (`app/[id]/page.tsx`). Paths and patterns use forward slashes.
 */

/** The most readings a pattern may have (`{a,b}{c,d}` has four). */
const MAX_READINGS = 64;
const MAX_PATTERN = 500;

/** A pattern's readings, each split at its slashes; null when it has too many to match. */
export type Glob = readonly (readonly string[])[] | null;

const ANY_FOLDERS = "**";

/** `text` with its first `{a,b}` written out; undefined when it has none. */
function expandOnce(text: string): string[] | undefined {
  for (let open = text.indexOf("{"); open !== -1; open = text.indexOf("{", open + 1)) {
    let depth = 0;
    let from = open + 1;
    const parts: string[] = [];
    for (let i = open; i < text.length; i++) {
      const c = text[i];
      if (c === "{") depth += 1;
      else if (c === "," && depth === 1) {
        parts.push(text.slice(from, i));
        from = i + 1;
      } else if (c === "}" && --depth === 0) {
        if (parts.length === 0) break; // `{id}`: a name.
        parts.push(text.slice(from, i));
        return parts.map((part) => text.slice(0, open) + part + text.slice(i + 1));
      }
    }
  }
  return undefined;
}

/** A reading's segments, a `**` within a name split into the names around it; null: too many ways. */
function segmentsOf(reading: string): string[][] | null {
  let out: string[][] = [[]];
  for (const segment of reading.split("/")) {
    const plain = segment.replace(/\*{3,}/g, ANY_FOLDERS);
    const at = plain === ANY_FOLDERS ? -1 : plain.indexOf(ANY_FOLDERS);
    if (at === -1) {
      for (const list of out) if (plain !== ANY_FOLDERS || list.at(-1) !== plain) list.push(plain);
      continue;
    }
    // `a**b`: in one name, or across folders.
    const [before, after] = [plain.slice(0, at), plain.slice(at).replaceAll(ANY_FOLDERS, "*")];
    out = out.flatMap((list) => [
      [...list, before + after],
      [...list, `${before}*`, ANY_FOLDERS, after],
    ]);
    // Each such name doubles them, so stop here and not once all are written out.
    if (out.length > MAX_READINGS) return null;
  }
  return out;
}

export function compileGlob(pattern: string): Glob {
  if (pattern.length > MAX_PATTERN) return null;
  const readings = new Set<string>([pattern]);
  for (const reading of readings) {
    for (const next of expandOnce(reading) ?? []) readings.add(next);
    if (readings.size > MAX_READINGS) return null;
  }
  const out: string[][] = [];
  for (const reading of readings) {
    const segments = segmentsOf(reading);
    if (!segments || out.length + segments.length > MAX_READINGS) return null;
    out.push(...segments);
  }
  return out;
}

/** Whether `char` is in the set that opens at `at` (`[a-z]`), and where the set ends. */
function inSet(pattern: string, at: number, char: string): { end: number; hit: boolean } | null {
  const end = pattern.indexOf("]", at + 2);
  if (end === -1) return null;
  const not = pattern[at + 1] === "!" || pattern[at + 1] === "^";
  let hit = false;
  for (let i = at + (not ? 2 : 1); i < end; i++) {
    const to = pattern[i + 1] === "-" && i + 2 < end ? (pattern[i + 2] as string) : undefined;
    const from = pattern[i] as string;
    if (to ? from <= char && char <= to : from === char) hit = true;
    if (to) i += 2;
  }
  return { end, hit: hit !== not };
}

/** One name against one segment; `sets` says whether brackets are a set or as written. */
function nameMatches(name: string, pattern: string, sets: boolean): boolean {
  let n = 0;
  let p = 0;
  let star = -1;
  let from = 0;
  while (n < name.length) {
    const c = pattern[p];
    const set = sets && c === "[" ? inSet(pattern, p, name[n] as string) : null;
    if (c === "*") {
      star = p++;
      from = n;
    } else if (set ? set.hit : c !== undefined && (c === "?" || c === name[n])) {
      p = set ? set.end + 1 : p + 1;
      n += 1;
    } else if (star !== -1) {
      p = star + 1;
      n = ++from;
    } else return false;
  }
  while (pattern[p] === "*") p += 1;
  return p === pattern.length;
}

function readingMatches(names: readonly string[], segments: readonly string[]): boolean {
  const same = (n: number, s: number) => {
    const [name, segment] = [names[n] as string, segments[s] as string];
    return (
      nameMatches(name, segment, false) ||
      (segment.includes("[") && nameMatches(name, segment, true))
    );
  };
  let n = 0;
  let s = 0;
  let any = -1;
  let from = 0;
  while (n < names.length) {
    if (segments[s] === ANY_FOLDERS) {
      any = s++;
      from = n;
    } else if (s < segments.length && same(n, s)) {
      n += 1;
      s += 1;
    } else if (any !== -1) {
      s = any + 1;
      n = ++from;
    } else return false;
  }
  while (segments[s] === ANY_FOLDERS) s += 1;
  return s === segments.length;
}

/**
 * Whether `path` matches. A pattern that names one file or folder also matches all below it, so a
 * folder counts however it is written. Undefined when the pattern has too many readings to tell.
 */
export function globMatches(path: string, glob: Glob): boolean | undefined {
  if (!glob) return undefined;
  const names = path.split("/");
  return glob.some((segments) => {
    if (readingMatches(names, segments)) return true;
    const last = segments.at(-1) ?? "";
    if (/[*?]/.test(last)) return false;
    return readingMatches(names, [...segments, ANY_FOLDERS]);
  });
}
