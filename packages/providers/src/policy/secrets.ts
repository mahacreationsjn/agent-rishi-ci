import { CD } from "./command-words";
import { fromFileUrl } from "./path-forms";
import { isSecretPath } from "./paths";
import { readFd, readFind } from "./search-runs";
import { parseSearch, SEARCHES, type SearchWord } from "./search-words";
import { filterNames } from "./secret-wildcards";
import type { WordPaths } from "./shell";

/**
 * Secrets rules of the risk classifier (§11.2): which words of a command read a credentials
 * file (`./env-dumps` has the commands that dump the environment). Writing a secrets file inside
 * the worktree is not access (`cp .env.example .env`); reading one is.
 */

/**
 * The argument as a path, or undefined when it can't be one: inline code, multi-line text
 * or anything with shell or code punctuation (`selected={row.key`) is not a file name. A
 * variable in braces (`${HOME}/.env`, PowerShell's `${env:USERPROFILE}\.aws\credentials`) is a
 * path, and so is an option's value: `--file=x`, or PowerShell's colon-bound `-Path:x` and
 * `-LiteralPath:x`.
 */
export function asPath(arg: string): string | undefined {
  const value = fromFileUrl(
    arg
      .replace(/^-+[a-z-]*=/i, "")
      .replace(/^-[a-z][a-z-]*:(?=.)/i, "")
      // `dd if=.env`; and what stands for a folder: `$(pwd)/.env`.
      .replace(/^if=/, "")
      .replace(HERE, "."),
    false,
  );
  // A variable in braces and a class in a pattern (`[[=x=]]`) are parts of a path.
  const plain = value.replace(/\$\{(?:env:)?\w+\}|\[([:=.])\w*\1\]/gi, "");
  if (!value || /[\n\r{}()<>|;=`]/.test(plain)) {
    return undefined;
  }
  return value;
}

/** The current folder or the repository's top one, in front of a file of theirs. */
const HERE = /^(?:\$\(\s*(?:pwd|git rev-parse --show-toplevel)\s*\)|`\s*pwd\s*`)(?=\/)/;

/** Commands whose words are data or only checked for existence (`echo .env >> .gitignore`). */
export const DATA = new Set(["echo", "printf", "write-output", "write-host", "test", "[", "[["]);
/** Commands that list or describe files without reading them (`ls certs/*.pem`). */
export const LISTS = new Set([
  "ls",
  "dir",
  "get-childitem",
  "gci",
  "find",
  "fd",
  "tree",
  "stat",
  "du",
  "test-path",
]);

/** `find -exec cat {}` and `fd -x cat`: a listing that runs a command on what it finds. */
export function runsOnFound(bin: string, args: readonly string[]): boolean {
  if (bin === "find") return readFind([...args]).runs.length > 0;
  return bin === "fd" && readFd([...args]).runs.length > 0;
}

/**
 * The first argument that reads a credentials file, if any. `written` are the paths the command
 * writes (a copy's destination), which classifyWrite judges instead. `isSecret` decides which
 * paths count (default: secrets files by name). `paths` gives what a word may stand for (each
 * element of a PowerShell list, `shell.wordPaths`). A search's patterns are skipped whole, list
 * elements included: the tool searches for them, not in them. With `filters`, a search's file
 * filter is judged by the names it stands for (`./secret-wildcards`), and `isSecret` is told.
 */
export function secretArgument(
  bin: string,
  args: string[],
  written: readonly string[] = [],
  isSecret: (path: string, filter?: boolean) => boolean = isSecretPath,
  paths: WordPaths = (word, from) => [word.slice(from)],
  filters = false,
): string | undefined {
  // Moving into a folder reads nothing in it.
  if (DATA.has(bin) || CD.has(bin)) return undefined;
  if (LISTS.has(bin) && !runsOnFound(bin, args)) return undefined;
  const words: Pick<SearchWord, "text" | "arg" | "from" | "pattern">[] = SEARCHES.has(bin)
    ? parseSearch(bin, args).flatMap((word) => {
        const names = filters ? filterNames(bin, word) : undefined;
        // Named, not opened as written: `arg` -1 has the text judged as it is.
        return names?.map((text) => ({ ...word, text, arg: -1 })) ?? [word];
      })
    : args.map((text, arg) => ({ text, arg, from: 0, pattern: false }));
  const found = words.find((w) => {
    if (w.pattern || written.includes(w.text)) return false;
    const candidates = w.arg >= 0 ? paths(args[w.arg] as string, w.from) : [w.text];
    return candidates.some((word) =>
      braceAlternatives(word).some((alt) =>
        [alt, uploaded(alt)].some((form) => {
          const value = asPath(form);
          return value !== undefined && isSecret(value, filters && w.arg < 0);
        }),
      ),
    );
  });
  return found?.text;
}

/**
 * The file an upload word names (`curl -F file=@x`, `--data-binary @x`, `--data=@x`): the word
 * without its option, field name and `@`. Unchanged when it has no `@`.
 */
function uploaded(word: string): string {
  return word.replace(/^(-+[a-z-]*=|-[a-zA-Z])?([\w.-]*=[@<]|@)(?=.)/i, "");
}

/** The most words one argument's brace expansion is followed to. */
const MAX_ALTERNATIVES = 64;

/**
 * The words a shell's brace expansion makes of `word` (`~/.ssh/{id_rsa,x}` -> `~/.ssh/id_rsa`,
 * `~/.ssh/x`), capped; just `word` when it has no `{a,b}` group.
 */
export function braceAlternatives(word: string): string[] {
  const group = /\{([^{}]*,[^{}]*)\}/.exec(word);
  if (!group?.[1]) return [word];
  const before = word.slice(0, group.index);
  const after = word.slice(group.index + group[0].length);
  const out: string[] = [];
  for (const part of group[1].split(",")) {
    for (const alt of braceAlternatives(before + part + after)) {
      if (out.length >= MAX_ALTERNATIVES) return out;
      out.push(alt);
    }
  }
  return out;
}

/** Files a tool writes through its own options (`openssl req -keyout key.pem -out cert.pem`). */
export function toolOutputs(bin: string, args: string[]): string[] {
  if (bin !== "openssl" && bin !== "ssh-keygen") return [];
  const flags = bin === "openssl" ? ["-out", "-keyout"] : ["-f"];
  return args.flatMap((a, i) => (flags.includes(a) && args[i + 1] ? [args[i + 1] as string] : []));
}
