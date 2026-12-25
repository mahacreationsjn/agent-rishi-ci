import type { ParsedVision, ProtectedAreas } from "./factory-vision-api";

/**
 * Parsing of a project vision file (§10.1): `##` sections whose bullets are the entries;
 * a paragraph counts as one entry too, except under Protected areas, where only a bullet protects.
 * Protected areas become path globs (anything in backticks, or that looks like a path) and
 * topics (plain words). Shared so the server's merge checks and the UI's live preview agree.
 */

type SectionKey = keyof Omit<ParsedVision, "protectedAreas"> | "protected";

const SECTIONS: Array<[RegExp, SectionKey]> = [
  [/^goals?\b/i, "goals"],
  [/^(target\s+)?users?\b|^audience/i, "users"],
  [/^principles?\b|^values?\b/i, "principles"],
  [/^out\s+of\s+scope|^non[-\s]?goals?/i, "outOfScope"],
  [/^quality(\s+bar)?\b/i, "qualityBar"],
  [/^protected(\s+areas?)?\b/i, "protected"],
];

/** Topics that also imply paths, so "payments" protects `src/payments/...` too. */
const TOPIC_GLOBS: Record<string, string[]> = {
  auth: ["**/auth/**", "**/*auth*.*"],
  authentication: ["**/auth/**", "**/*auth*.*"],
  payments: ["**/payment*/**", "**/billing/**", "**/*payment*.*", "**/*billing*.*"],
  billing: ["**/billing/**", "**/*billing*.*"],
  "data migrations": ["**/migrations/**", "**/*migration*.*"],
  migrations: ["**/migrations/**", "**/*migration*.*"],
  infrastructure: ["**/infra/**", "**/terraform/**", "**/*.tf", ".github/workflows/**"],
  infra: ["**/infra/**", "**/terraform/**", "**/*.tf", ".github/workflows/**"],
  licensing: ["LICENSE", "LICENSE.*", "COPYING"],
  license: ["LICENSE", "LICENSE.*", "COPYING"],
};

function cleanBullet(line: string): string | null {
  const m = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
  if (!m?.[1]) return null;
  const text = m[1].trim();
  if (!text || /^\[ \]$/.test(text)) return null;
  return text;
}

/** Parse a vision file. Unknown sections are ignored; missing ones are empty. */
export function parseVision(markdown: string): ParsedVision {
  const out: ParsedVision = {
    goals: [],
    users: [],
    principles: [],
    outOfScope: [],
    qualityBar: [],
    protectedAreas: { globs: [], topics: [] },
  };
  const protectedLines: string[] = [];
  let section: SectionKey | null = null;
  let level = 0;
  // What the line before was: a paragraph goes on, a line under a bullet belongs to the bullet.
  let before: "paragraph" | "bullet" | "comment" | null = null;
  for (const raw of markdown.split(/\r?\n/)) {
    const heading = /^(#{2,3})\s+(.+?)\s*#*\s*$/.exec(raw);
    if (heading?.[1] && heading[2]) {
      before = null;
      // A subheading groups a section's bullets: it never ends the section it is in.
      if (section && heading[1].length > level) continue;
      const name = heading[2];
      section = SECTIONS.find(([re]) => re.test(name))?.[1] ?? null;
      level = heading[1].length;
      continue;
    }
    if (!section) continue;
    const bullet = cleanBullet(raw);
    if (bullet) {
      before = "bullet";
      if (section === "protected") protectedLines.push(bullet);
      else out[section].push(bullet);
      continue;
    }
    const text = raw.trim();
    if (before === "comment" || text.startsWith("<!--")) {
      before = text.includes("-->") ? null : "comment";
    } else if (!text) {
      before = null;
    } else if (
      section !== "protected" &&
      before !== "bullet" &&
      !/^\s*(?:[-*+]|\d+[.)])(?:\s|$)/.test(raw)
    ) {
      const entries = out[section];
      const last = before === "paragraph" ? entries.pop() : undefined;
      entries.push(last ? `${last} ${text}` : text);
      before = "paragraph";
    }
  }
  out.protectedAreas = parseProtectedAreas(protectedLines);
  return out;
}

/** Bold and italics around words, never the stars of a glob. */
const EMPHASIS = /(\*\*|__|\*|_)(?=[\p{L}\p{N}])([^*_/]*[\p{L}\p{N}.:)])\1/gu;
/** Where a bullet's entries end and its explanation starts: `payments: ...`, `auth (...)`. */
const EXPLANATION = /\s+[-–—:(]|:(?:\s|$)/;
/** Between the entries of one bullet: `auth, payments and billing`. */
const BETWEEN = /\s*[,;]\s*(?:(?:and|or|&)\s+)?|\s+(?:and|or|&)\s+/i;
/** A topic is looked for as written in titles and descriptions: a sentence never is found. */
const TOPIC_WORDS = 4;

/**
 * Split protected-area bullets into path globs and topics. A bullet that gives neither is
 * `unclear`: it can't be enforced, so the factory asks a person about every merge while it stands.
 */
export function parseProtectedAreas(lines: string[]): ProtectedAreas {
  const globs = new Set<string>();
  const topics = new Set<string>();
  const unclear: string[] = [];
  for (const line of lines) {
    const before = globs.size + topics.size;
    let known = false;
    const glob = (value: string) => {
      known = true;
      globs.add(value);
    };
    const text = line.replace(/`([^`]+)`/g, (_, code: string) => {
      if (code.trim()) glob(code.trim());
      return "`";
    });
    const entries = text.replace(EMPHASIS, "$2").split(EXPLANATION)[0] ?? "";
    for (const entry of entries.split(BETWEEN).map((e) => e.trim())) {
      // Words next to a path in backticks say what it is.
      if (!entry || entry.includes("`")) continue;
      const paths = entry.split(/\s+/).filter((word) => /[/*]/.test(word));
      if (paths.length > 0) {
        for (const path of paths) glob(path);
        continue;
      }
      const isFile = /^[\w.-]+\.\w{1,6}$/.test(entry) || /^[A-Z]+$/.test(entry);
      if (isFile) glob(entry);
      const topic = entry.toLowerCase().replace(/[.:;]+$/, "");
      const implied = Object.hasOwn(TOPIC_GLOBS, topic) ? TOPIC_GLOBS[topic] : undefined;
      if (isFile && (!implied || topic.startsWith("licen"))) continue;
      if (!topic || topic.split(/\s+/).length > TOPIC_WORDS) continue;
      known = true;
      topics.add(topic);
      for (const g of implied ?? []) globs.add(g);
    }
    if (!known && globs.size + topics.size === before) unclear.push(line);
  }
  return {
    globs: [...globs],
    topics: [...topics],
    ...(unclear.length > 0 ? { unclear } : {}),
  };
}
