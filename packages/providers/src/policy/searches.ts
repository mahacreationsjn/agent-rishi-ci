import { credentialsRisk } from "./agent-rishi-home";
import { searchReaches, searchReachesHome } from "./agent-rishi-search";
import { mostSevere, type RiskAssessment, SAFE } from "./assessment";
import { braceAlternatives } from "./secrets";
import { classifyRead, type RiskContext } from "./targets";

/** A search tool's call: it reads the files under `path` that `globs` match, at any depth. */
export interface FileSearch {
  /** The file or folder searched; the shell's folder without one. */
  path?: string | undefined;
  /** Its file name filters; several may stand in one, separated by spaces or commas. */
  globs?: readonly (string | undefined)[];
}

/** The patterns of a filter: separated by spaces or commas outside braces, `!` ones left out. */
function patternsOf(filter: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let part = "";
  for (const c of filter) {
    if (c === "{") depth++;
    else if (c === "}") depth = Math.max(0, depth - 1);
    if (depth === 0 && /[\s,]/.test(c)) {
      parts.push(part);
      part = "";
    } else part += c;
  }
  parts.push(part);
  return parts.filter((p) => p !== "" && !p.startsWith("!"));
}

/**
 * Names a filter may stand for, to judge it by. One that gives only an extension (`*.json`) is
 * judged by that, not by every file it could match: a plain search would ask each time.
 */
function namesLike(pattern: string): string[] {
  // `*` alone names every file, and none in particular.
  if (!/[^*?/.]/.test(pattern)) return [];
  const plain = ["", "x"].map((fill) => pattern.replace(/[*?]+/g, fill));
  return /^[*?]+(\.\w+)+$/.test(pattern) ? plain : [pattern, ...plain];
}

/**
 * The risk of a search tool's call, by what it would read: its target, the secrets files its
 * filter names, and Agent Rishi's own home from a folder above it.
 */
export function classifySearch(search: FileSearch, ctx: RiskContext): RiskAssessment {
  const target = search.path || undefined;
  const patterns = (search.globs ?? []).flatMap((g) => (g ? patternsOf(g) : []));
  const roots = target ? [target] : [];
  const root = searchReaches(roots, patterns, ctx);
  const below = root ? undefined : searchReachesHome(roots, ctx);
  const named = patterns
    .flatMap((pattern) => braceAlternatives(pattern))
    // `**/` stands for any folder, also none: what is left names the file.
    .map((pattern) => pattern.replace(/^(\*\*\/)+/, ""))
    .flatMap(namesLike)
    .map((pattern) =>
      classifyRead(target ? `${target.replace(/[\\/]+$/, "")}/${pattern}` : pattern, ctx),
    );
  return mostSevere([
    target ? classifyRead(target, ctx) : SAFE,
    ...named,
    root ? credentialsRisk(`Reaches Agent Rishi's own credentials from ${root}`) : SAFE,
    below ? credentialsRisk(`Reaches Agent Rishi's own home from ${below}`) : SAFE,
  ]);
}
