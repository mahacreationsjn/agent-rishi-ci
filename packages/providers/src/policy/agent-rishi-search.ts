import { PRIVATE_MCP_CONFIG_NAME, PRIVATE_MCP_FOLDER_PREFIX } from "../util/private-mcp-config";
import {
  agentPattern,
  agentRishiCredentialCopies,
  agentRishiCredentialFiles,
  agentRishiSecretFolders,
  forReading,
  resolvePattern,
  slashes,
  touchesAgentRishiCredentials,
  touchesAgentRishiHome,
} from "./agent-rishi-home";
import { isInside, type PathContext, pathApi, samePath } from "./paths";
import { findPaths, readFd } from "./search-runs";
import {
  parseSearch,
  SEARCHES,
  type SearchWord,
  searchOperands,
  searchOptionValues,
} from "./search-words";
import { braceAlternatives, DATA, runsOnFound } from "./secrets";
import type { WordPaths } from "./shell";
import { wildcardMatchesNumbered, wildcardPattern } from "./wildcard";

/**
 * Searches and listings that reach Agent Rishi's home, or its credential files, from a folder above
 * them (§11.2, #320). A recursive search (`grep -r`, `rg`, `findstr /s`) reads every file under
 * its roots that its name filters let through. A listing (`find`, `fd`, `ls`, `Get-ChildItem`)
 * only names files, which counts once the names feed another command: through a pipe
 * (`find ~ -name install-token | xargs cat`), a substitution (`cat $(find …)`) or `-exec`.
 * Listing a folder inside the home counts by itself (`listsAgentRishiHome`).
 */

/** Where a command looks for files: its roots, whether it goes into subfolders, and the name
 * patterns it keeps (none: every file). */
interface Walk {
  roots: string[];
  recursive: boolean;
  names: string[];
}

/** The values of an option, given as `name X`, `name=X` or `name:X`, each time it appears. */
function optionValues(args: string[], names: string[], anyCase: boolean): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    const word = anyCase ? a.toLowerCase() : a;
    if (names.includes(word)) {
      if (i + 1 < args.length) out.push(args[i + 1] as string);
      i += 1;
      continue;
    }
    const bound = names.find((n) => word.startsWith(`${n}=`) || word.startsWith(`${n}:`));
    if (bound) out.push(a.slice(bound.length + 1));
  }
  return out;
}

const GREPS = new Set(["grep", "egrep", "fgrep", "zgrep"]);

/** `grep -r`, `-R`, `-rn`, `--recursive`, `-d recurse`: grep reads folders only then. */
function grepRecursive(words: SearchWord[]): boolean {
  return (
    words.some(
      (w) =>
        w.role === "option" &&
        /^(-r|-R|--recursive|--dereference-recursive)$/.test(w.option ?? w.text),
    ) || searchOptionValues(words, ["-d", "--directories"]).includes("recurse")
  );
}

/**
 * The folders a search reads recursively, with its name filters. Roles come from `parseSearch`
 * (`grep -re. ~` is `grep -r -e . ~`; in `rg -r-g x ~`, `-g` is replacement text, not a filter),
 * and each root may be a PowerShell list (`paths`).
 */
function searchWalks(bin: string, args: string[], ctx: PathContext, paths: WordPaths): Walk[] {
  const words = parseSearch(bin, args);
  const operands = searchOperands(words).flatMap((w) => paths(args[w.arg] as string, w.from));
  if (bin === "rg" || bin === "ag" || bin === "ack") {
    // Only ripgrep's globs narrow; `!glob` excludes, and other filters are regexes or types.
    const names =
      bin === "rg"
        ? searchOptionValues(words, ["-g", "--glob", "--iglob"]).filter((n) => !n.startsWith("!"))
        : [];
    return [{ roots: operands, recursive: true, names }];
  }
  if (GREPS.has(bin)) {
    if (!grepRecursive(words)) return [];
    const names = searchOptionValues(words, ["--include"]);
    return [{ roots: operands, recursive: true, names }];
  }
  const sub = words.some(
    (w) => w.role === "option" && /^(?:-|\/{1,2})[a-z]*s[a-z]*$/i.test(w.text),
  );
  if (bin === "findstr" && sub) {
    // `findstr /s x C:\dir\*.txt` reads `*.txt` in `C:\dir` and every folder below it.
    const p = pathApi(ctx);
    return operands.map((operand) => ({
      roots: [p.dirname(operand)],
      recursive: true,
      names: [p.basename(operand)],
    }));
  }
  return [];
}

const LISTINGS = new Set(["get-childitem", "gci", "dir", "ls"]);
const LISTING_VALUED = ["-filter", "-include", "-exclude", "-depth", "-attributes"];
/** The folders a listing goes through, with its name filters. */
function listingWalk(bin: string, args: string[]): Walk | undefined {
  if (bin === "find") {
    const either = args.some((a) => ["-o", "-or", "!", "-not"].includes(a));
    return {
      roots: findPaths(args),
      recursive: true,
      names: either ? [] : optionValues(args, ["-name", "-iname"], false),
    };
  }
  if (bin === "fd") {
    // `fd [pattern] [path…]`: the pattern is a regular expression, so it doesn't narrow here.
    return { roots: readFd(args).roots, recursive: true, names: [] };
  }
  if (!LISTINGS.has(bin)) return undefined;
  const recursive = args.some(
    (a) =>
      /^-rec/i.test(a) ||
      a === "-r" ||
      a === "-s" ||
      /^-[a-zA-Z]*R[a-zA-Z]*$/.test(a) ||
      /^\/s$/i.test(a),
  );
  const named = optionValues(args, ["-path", "-literalpath"], true);
  const positional: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    const lower = a.toLowerCase();
    if (LISTING_VALUED.includes(lower) || lower === "-path" || lower === "-literalpath") i += 1;
    else if (!a.startsWith("-") && !/^\/[a-z](:\S*)?$/i.test(a)) positional.push(a);
  }
  return {
    roots: [...named, ...positional].flatMap((root) => root.split(",")),
    recursive,
    names: optionValues(args, ["-filter", "-include"], true).flatMap((n) => n.split(",")),
  };
}

/**
 * True when listing `dir` (and, recursively, its subfolders) reaches `folder`: by its path, or
 * through the wildcards the agent wrote in it (never ones in Agent Rishi's home path).
 */
function holds(dir: string, folder: string, recursive: boolean, ctx: PathContext): boolean {
  if (recursive ? isInside(folder, dir, ctx) : samePath(dir, folder, ctx)) return true;
  const pattern = agentPattern(dir, ctx);
  if (!pattern) return false;
  const p = pathApi(ctx);
  for (let at = folder; ; at = p.dirname(at)) {
    if (pattern.test(slashes(at, ctx))) return true;
    if (!recursive || p.dirname(at) === at) return false;
  }
}

/**
 * True when `file`, found under `root`, passes one of the name filters (or there are none).
 * With `copies`, `file` is where copies of a credential file start (`<file>.invalid-`): true
 * when a filter lets any of them through.
 */
function keeps(names: string[], file: string, root: string, ctx: PathContext, copies = false) {
  if (names.length === 0) return true;
  const p = pathApi(ctx);
  const base = p.basename(file);
  const below = slashes(p.relative(root, file), ctx);
  return names
    .flatMap((name) => braceAlternatives(name.trim().replace(/^\.[\\/]/, "")))
    .some((name) => {
      const glob = slashes(name, ctx);
      const target = /[\\/]/.test(name) ? below : base;
      if (copies) return wildcardMatchesNumbered(glob, target, true) ?? true;
      const pattern = wildcardPattern(glob, true);
      return pattern ? pattern.test(target) : true;
    });
}

/**
 * True when walking `dir` reaches a file in a secret folder (`agentRishiSecretFolders`): from inside
 * it, or from above it when the walk goes into subfolders, and a name filter keeps the files
 * Agent Rishi writes there (`<folder>/session-<id>-<random>/mcp.json`).
 */
function reachesSecretFolder(dir: string, walk: Walk, ctx: PathContext): boolean {
  const p = pathApi(ctx);
  const sample = `${PRIVATE_MCP_FOLDER_PREFIX}s1-AbC123`;
  return agentRishiSecretFolders(ctx).some(
    (folder) =>
      (isInside(dir, folder, ctx) || holds(dir, folder, walk.recursive, ctx)) &&
      keeps(walk.names, p.join(folder, sample, PRIVATE_MCP_CONFIG_NAME), dir, ctx),
  );
}

/** The root of `walk` from which it reaches a credential file or a copy of one, if any. */
function walkReaches(walk: Walk, ctx: PathContext): string | undefined {
  const files = agentRishiCredentialFiles(ctx);
  const copies = agentRishiCredentialCopies(ctx);
  const p = pathApi(ctx);
  const reaches = (dir: string, file: string, copy: boolean) =>
    holds(dir, p.dirname(file), walk.recursive, ctx) && keeps(walk.names, file, dir, ctx, copy);
  for (const root of walk.roots.length ? walk.roots : ["."]) {
    for (const alt of braceAlternatives(root)) {
      const dir = resolvePattern(alt, ctx);
      if (
        files.some((f) => reaches(dir, f, false)) ||
        copies.some((c) => reaches(dir, c, true)) ||
        reachesSecretFolder(dir, walk, ctx)
      ) {
        return root;
      }
    }
  }
  return undefined;
}

/**
 * The root of `walk` from which it goes into Agent Rishi's home outside the session's own folders:
 * a root there, or a folder above the home when it goes into subfolders. Name filters don't
 * narrow it: other sessions' worktrees there hold every kind of file.
 */
function walkReachesHome(walk: Walk, ctx: PathContext): string | undefined {
  const home = ctx.agentRishiHome;
  if (!home) return undefined;
  for (const root of walk.roots.length ? walk.roots : ["."]) {
    for (const alt of braceAlternatives(root)) {
      if (touchesAgentRishiHome(alt, ctx)) return root;
      if (walk.recursive && holds(resolvePattern(alt, ctx), home, true, ctx)) return root;
    }
  }
  return undefined;
}

/**
 * A recursive search from `roots` (Claude's Grep), keeping files whose names match `names`:
 * the root it reaches a credential file from, if any.
 */
export function searchReaches(
  roots: string[],
  names: string[],
  ctx: PathContext,
): string | undefined {
  return ctx.agentRishiHome ? walkReaches({ roots, recursive: true, names }, ctx) : undefined;
}

/**
 * A recursive search from `roots` (Claude's Grep): the root it reaches Agent Rishi's home from. A
 * search only reads, so the session's own artifacts folder is not part of the home here.
 */
export function searchReachesHome(roots: string[], ctx: PathContext): string | undefined {
  return walkReachesHome({ roots, recursive: true, names: [] }, forReading(ctx));
}

/** How a walk reaches what is guarded, and how a single path does. */
interface Guard {
  walk: (walk: Walk, ctx: PathContext) => string | undefined;
  path: (path: string, ctx: PathContext) => boolean;
}
const CREDENTIALS: Guard = { walk: walkReaches, path: touchesAgentRishiCredentials };
const HOME: Guard = { walk: walkReachesHome, path: touchesAgentRishiHome };

/**
 * How a command reaches what `guard` protects other than by naming it: a recursive search from a
 * folder above it, or a listing (or `echo`ed path) whose output `feeds` another command. `paths`
 * gives what a word may stand for (a PowerShell list's elements). Returns the word it reaches
 * it through.
 */
function throughFolder(
  guard: Guard,
  bin: string,
  args: string[],
  ctx: PathContext,
  feeds: boolean,
  paths: WordPaths,
): string | undefined {
  if (!ctx.agentRishiHome) return undefined;
  if (SEARCHES.has(bin)) {
    for (const walk of searchWalks(bin, args, ctx, paths)) {
      const root = guard.walk(walk, ctx);
      if (root) return root;
    }
  }
  const copied = copiedFolders(bin, args);
  if (copied.length > 0) {
    const root = guard.walk({ roots: copied, recursive: true, names: [] }, ctx);
    if (root) return root;
  }
  if (feeds || runsOnFound(bin, args)) {
    const walk = listingWalk(bin, args);
    const root = walk && guard.walk(walk, ctx);
    if (root) return root;
  }
  if (feeds && DATA.has(bin)) {
    return args.find((a) => paths(a, 0).some((path) => guard.path(path, ctx)));
  }
  return undefined;
}

/**
 * The operands of a command that reads whole folders to compare, copy or pack them (`diff -r`,
 * `cp -r`, `tar -c`, `zip -r`, `rsync -a`), when it goes into folders; none otherwise.
 */
function copiedFolders(bin: string, args: string[]): string[] {
  const recursive = (letters: RegExp) =>
    args.some((a) => (/^-[^-]/.test(a) && letters.test(a)) || /^--(rec|arc|dir)/.test(a));
  const operands = args.filter((a) => !a.startsWith("-"));
  switch (bin) {
    case "diff":
    case "zip":
    case "scp":
      return recursive(/r/) ? operands : [];
    case "cp":
      return recursive(/[rRa]/) ? operands : [];
    case "rsync":
      return recursive(/[ra]/) ? operands : [];
    case "copy-item":
    case "cpi":
      return args.some((a) => /^-r/i.test(a)) ? operands : [];
    case "robocopy":
    case "xcopy":
      return args.some((a) => /^\/{1,2}(e|s|mir)$/i.test(a)) ? operands : [];
    case "tar":
    case "bsdtar": {
      const packs =
        args.some(
          (a, i) =>
            (i === 0 || a.startsWith("-")) && /^-?[a-zA-Z]*[cru]/.test(a) && !a.startsWith("--"),
        ) || args.some((a) => /^--(cr|app|upd)/.test(a));
      if (!packs) return [];
      // `-C dir .` packs what is in `dir`.
      return [
        ...operands.filter((a) => a !== "."),
        ...(operands.includes(".") && !args.some((a) => /^(-C|--directory)/.test(a)) ? ["."] : []),
      ];
    }
    default:
      return [];
  }
}

const ANY_WORD: WordPaths = (word, from) => [word.slice(from)];

/** `throughFolder` for Agent Rishi's credential files. */
export function reachesThroughFolder(
  bin: string,
  args: string[],
  ctx: PathContext,
  feeds: boolean,
  paths: WordPaths = ANY_WORD,
): string | undefined {
  return throughFolder(CREDENTIALS, bin, args, ctx, feeds, paths);
}

/** `throughFolder` for the rest of Agent Rishi's home. */
export function reachesHomeThroughFolder(
  bin: string,
  args: string[],
  ctx: PathContext,
  feeds: boolean,
  paths: WordPaths = ANY_WORD,
): string | undefined {
  return throughFolder(HOME, bin, args, ctx, feeds, paths);
}

/** Listings `listingWalk` doesn't follow: every operand is a folder (or file) they describe. */
const DESCRIBES = new Set(["tree", "du", "stat"]);

/**
 * The folder a listing (`ls`, `dir`, `Get-ChildItem`, `find`, `fd`, `tree`, `du`, `stat`) names
 * inside Agent Rishi's home, outside the session's own folders, if any: listing the home, the
 * runner's folder or another session's worktree asks, whether or not the names feed a command.
 * With no folder given, a listing names the current one (`stat` needs one).
 */
export function listsAgentRishiHome(
  bin: string,
  args: string[],
  ctx: PathContext,
): string | undefined {
  if (!ctx.agentRishiHome) return undefined;
  const roots = DESCRIBES.has(bin)
    ? args.filter((a) => !a.startsWith("-"))
    : listingWalk(bin, args)?.roots;
  if (!roots) return undefined;
  const listed = roots.length || bin === "stat" ? roots : ["."];
  return listed.find((root) =>
    braceAlternatives(root).some((alt) => touchesAgentRishiHome(alt, ctx)),
  );
}
