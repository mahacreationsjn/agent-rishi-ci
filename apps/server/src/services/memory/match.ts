/**
 * Whether a memory is about a task (§22): they share a word that says something, in any language.
 * Words are compared whole or by their stem, never by trigrams alone, which also find `port` in
 * `support`. An index that picks candidates may use transcript search's trigrams (§6); this
 * still decides.
 */

/** Words most texts have, which say nothing about what a text is about. */
const COMMON = new Set(
  `the and for with from that this these those into onto than then when where while what which who
  why how are was were been being has have had does did doing not but can could should would will
  may might must shall its our your their they them you use used uses using new old add added get
  set make makes made also any all each every only always never before after about over under more
  most some such same other there here just like via per fix fixes fixed change changes changed
  need needs keep work works file files code task please
  మరియు కోసం ఒక ఇది అది ఈ ఆ కాని కానీ లేదా అని అయితే వద్ద నుండి నుంచి వరకు కూడా మాత్రమే ప్రతి
  అన్ని కొత్త పాత ఉంది ఉన్న ఉన్నాయి ఉండాలి లేదు కాదు చేయి చేయాలి చేసి చేసిన చేయడం చేయడానికి వాడు
  వాడాలి ముందు తరువాత తర్వాత ఇప్పుడు పని పనులు`
    .split(/\s+/)
    .filter(Boolean),
);

/** The words of a text that say something, lower case, each once. Marks (Telugu vowels) stay. */
export function keyWords(text: string): string[] {
  const words = text
    .normalize("NFC")
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}_./-]+/u)
    .map((w) => w.replace(/^[./-]+|[./-]+$/g, ""));
  return [...new Set(words)].filter((w) => w.length >= 3 && !COMMON.has(w));
}

/** Shortest beginning two forms of one word share. */
const STEM_MIN = 4;
/** What English puts after a word: `tests`, `tested`, `runners`, `testing`. */
const ENDING = /^(?:e?s|e?d|e?rs?|ings?)$/;

/**
 * Whether two words are the same or forms of one: `reconnect` and `reconnecting`, `పరీక్షలు` and
 * `పరీక్షలను`. They share more than two thirds of the longer one, or one is the other with an
 * ending (any, outside ASCII: Telugu endings run long). A path matches itself and what is in it.
 */
export function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < STEM_MIN) return false;
  if (long.includes("/")) return short.includes("/") && long.startsWith(`${short}/`);
  let shared = 0;
  while (shared < short.length && short[shared] === long[shared]) shared++;
  if (shared < STEM_MIN) return false;
  if (shared * 3 > long.length * 2) return true;
  return (
    shared === short.length && (!/^\p{ASCII}*$/u.test(short) || ENDING.test(long.slice(shared)))
  );
}

/** Counts how many of a task's words another text has. */
export function wordMatcher(task: readonly string[]): (words: readonly string[]) => number {
  // Two forms of a word begin alike, so only words with the same beginning are compared.
  const start = (word: string) => word.slice(0, STEM_MIN);
  const byStart = new Map<string, string[]>();
  for (const t of task) byStart.set(start(t), [...(byStart.get(start(t)) ?? []), t]);
  return (words) => {
    const found = new Set<string>();
    for (const w of words) {
      for (const t of byStart.get(start(w)) ?? []) if (sameWord(t, w)) found.add(t);
    }
    return found.size;
  };
}
