import { readdirSync } from "node:fs";
import { binName } from "./command-words";
import { isKnownFolder, resolveAgainst } from "./paths";
import { realpath } from "./real-paths";
import { fullName, type SearchWord } from "./search-words";
import { isSecretPath } from "./secret-paths";
import type { RiskContext } from "./targets";
import { WILDCARD, wildcardPattern } from "./wildcard";

/**
 * Wildcards that could name a secrets file but reach none (§11.2): `*.json` fits `credentials.json`,
 * and yet reading a folder's settings is everyday work that nobody should be asked about.
 */

/**
 * Names a search's filter may stand for, to judge it by. One that gives only an extension
 * (`*.json`) is judged by that, not by every file it could match: a plain search, which reads them
 * all, doesn't ask either.
 */
export function namesLike(pattern: string): string[] {
  // `*` alone names every file, and none in particular.
  if (!/[^*?/.]/.test(pattern)) return [];
  const plain = ["", "x"].map((fill) => pattern.replace(/[*?]+/g, fill));
  return /^[*?]+(\.\w+)+$/.test(pattern) ? plain : [pattern, ...plain];
}

const ONLY = ["--include", "-g", "--glob", "--iglob", "-include"];
const NOT = ["--exclude", "--exclude-dir", "-exclude"];

/**
 * What a search's file filter may read: the names an `--include` or `--glob` stands for, nothing
 * for an `--exclude`. Undefined for any other word.
 */
export function filterNames(bin: string, word: SearchWord): string[] | undefined {
  // An abbreviation may be another option's, and `rg` has no `--exclude`.
  const name = word.option === undefined ? "" : fullName(bin, word.option);
  const not = NOT.includes(name) && bin !== "rg";
  if (!not && !ONLY.includes(name)) return undefined;
  const value = word.role === "value" ? word.text : /^[^=:]+[=:](.+)$/s.exec(word.text)?.[1];
  if (value === undefined) return undefined;
  if (not) return [];
  // `.*` picks the hidden files, which is where most secrets are.
  return /(^|\/)\.[^/]*$/.test(value) ? [value] : namesLike(value);
}

/** Commands that open the files the shell gives them, and expand no pattern in a way of their own. */
const READERS = new Set([
  ...["cat", "head", "tail", "less", "more", "nl", "wc", "sort", "uniq", "cut", "diff", "jq"],
  ...["sed", "awk", "grep", "egrep", "fgrep", "get-content", "gc", "type", "select-string", "sls"],
]);

/** The most names of a folder that are looked at. */
const MAX_NAMES = 5_000;

/**
 * True when `path`, a word of the command `words`, ends in a wildcard that the shell expands in a
 * folder of this computer that holds no secrets file it matches. Anything that can't be seen (an
 * unknown or missing folder but `.github/workflows`, a wildcard in the folder's own name, a link the line makes) is false.
 */
export function reachesNoSecret(path: string, words: readonly string[], ctx: RiskContext): boolean {
  if (!READERS.has(binName(words[0])) || (ctx.platform ?? process.platform) !== process.platform) {
    return false;
  }
  const written = path.trim().replace(/^["']|["']$/g, "");
  const at = Math.max(written.lastIndexOf("/"), written.lastIndexOf("\\")) + 1;
  const base = written.slice(at);
  const folder = written.slice(0, at) || ".";
  if (!WILDCARD.test(base) || !isKnownFolder(folder, ctx) || ctx.links?.length) return false;
  const pattern = wildcardPattern(base, true);
  const dir = resolveAgainst(folder, ctx);
  if (!pattern || dir.includes("\0")) return false;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return missing && /[\\/]\.github[\\/]workflows[\\/]?$/.test(dir);
  }
  if (names.length > MAX_NAMES) return false;
  return !names.some((name) => {
    if (!pattern.test(name)) return false;
    const file = `${dir}/${name}`;
    return isSecretPath(file) || isSecretPath(realpath(file) ?? file);
  });
}
