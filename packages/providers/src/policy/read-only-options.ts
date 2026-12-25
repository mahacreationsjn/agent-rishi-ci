/**
 * The options the read-only allowlist (`./read-only`) knows, for programs with some option that
 * writes a file or runs a program (`sort -o out`, `find -exec`, `rg --pre cmd`). Such a program may
 * run only with options listed here, spelled in full: one that isn't listed is refused, whether it
 * writes, was added in a newer version or is a typing mistake. Every list holds only options that
 * read.
 */

/** The options one program or subcommand may be given. */
export interface KnownOptions {
  /** Short options without a value; they may share a word (`-la`). */
  flags?: string;
  /** Short options with a value, in the same word or the next. */
  valued?: string;
  /** Short options whose value, if any, is in the same word (`-M50%`, `-n5`). */
  attached?: string;
  /**
   * Long options, separated by spaces: `--name` takes no value, `--name=` one (after `=` or in the
   * next word), `--name[=]` one only after `=`, and `--name=?` one after `=` or in the next word,
   * if there is a next word.
   */
  long?: string;
  /** `-5` is a number of lines or commits. */
  digits?: boolean;
}

/** One option as it was given. */
export interface GivenOption {
  /** `-x` or `--name`. */
  name: string;
  value?: string;
}

export type ReadOptions =
  | { options: GivenOption[]; operands: string[]; refused?: undefined }
  | { refused: string; options?: undefined; operands?: undefined };

type LongKind = "none" | "value" | "optional" | "last";

const longCache = new WeakMap<KnownOptions, Map<string, LongKind>>();

function longOptions(known: KnownOptions): Map<string, LongKind> {
  const cached = longCache.get(known);
  if (cached) return cached;
  const map = new Map<string, LongKind>();
  for (const word of (known.long ?? "").split(/\s+/).filter(Boolean)) {
    if (word.endsWith("[=]")) map.set(word.slice(0, -3), "optional");
    else if (word.endsWith("=?")) map.set(word.slice(0, -2), "last");
    else if (word.endsWith("=")) map.set(word.slice(0, -1), "value");
    else map.set(word, "none");
  }
  longCache.set(known, map);
  return map;
}

/** A value in a word of its own that looks like an option is refused, except a number (`-1`). */
const NOT_A_VALUE = /^-(?!\d+[a-zA-Z]*$)./;

/**
 * Read `args` by the options that are `known`. `refused` names the first word that isn't one, or
 * whose value is missing. `label`: the command as the message names it.
 */
export function readOptions(
  label: string,
  args: readonly string[],
  known: KnownOptions,
): ReadOptions {
  const long = longOptions(known);
  const options: GivenOption[] = [];
  const operands: string[] = [];
  const refused = (what: string): ReadOptions => ({
    refused: `${label} ${what} is not an option the read-only check knows`,
  });
  const missing = (what: string): ReadOptions => ({
    refused: `${label} ${what} needs a value that doesn't look like an option`,
  });
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--") {
      operands.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      operands.push(arg);
      continue;
    }
    if (arg.startsWith("--")) {
      const at = arg.indexOf("=");
      const name = at < 0 ? arg : arg.slice(0, at);
      const kind = long.get(name);
      if (!kind || (kind === "none" && at >= 0)) return refused(name);
      if (at >= 0) options.push({ name, value: arg.slice(at + 1) });
      else if (kind === "none" || kind === "optional") options.push({ name });
      else {
        const value = args[i + 1];
        if (value === undefined && kind === "last") options.push({ name });
        else if (value === undefined || NOT_A_VALUE.test(value)) return missing(name);
        else {
          options.push({ name, value });
          i += 1;
        }
      }
      continue;
    }
    if (known.digits && /^-\d+$/.test(arg)) {
      options.push({ name: "-n", value: arg.slice(1) });
      continue;
    }
    for (let j = 1; j < arg.length; j += 1) {
      const c = arg[j] as string;
      const rest = arg.slice(j + 1);
      if (known.flags?.includes(c)) {
        options.push({ name: `-${c}` });
      } else if (known.attached?.includes(c)) {
        options.push(rest ? { name: `-${c}`, value: rest } : { name: `-${c}` });
        break;
      } else if (known.valued?.includes(c)) {
        const value = rest || args[i + 1];
        if (value === undefined || (!rest && NOT_A_VALUE.test(value))) return missing(`-${c}`);
        options.push({ name: `-${c}`, value });
        if (!rest) i += 1;
        break;
      } else return refused(arg);
    }
  }
  return { options, operands };
}

const PROGRAMS: Record<string, KnownOptions> = {
  sort: {
    flags: "bdfgiMhnrRVcCmsuz",
    valued: "kSt",
    long: `--ignore-leading-blanks --dictionary-order --ignore-case --general-numeric-sort
      --ignore-nonprinting --month-sort --human-numeric-sort --numeric-sort --random-sort --reverse
      --sort= --version-sort --check[=] --key= --merge --buffer-size= --stable --field-separator=
      --parallel= --unique --zero-terminated`,
  },
  uniq: {
    flags: "cdDiuz",
    valued: "fsw",
    long: `--count --repeated --all-repeated[=] --skip-fields= --group[=] --ignore-case
      --skip-chars= --unique --zero-terminated --check-chars=`,
  },
  // Without `-o` (writes) and `-R` (writes a page for each folder).
  tree: {
    flags: "adfilxpsuvhgDFQNqrtcUAnCSJX",
    valued: "LPI",
    long: `--dirsfirst --filesfirst --noreport --prune --gitignore --ignore-case --matchdirs --du
      --si --sort= --inodes --device --charset= --filelimit= --timefmt=`,
  },
  // Without `-o` (writes), `-k` and `--lesskey-*` (their file can name a program to run).
  less: {
    flags: "NSRrFXEeiInMmsgGqQuU",
    valued: "bhjpxyz",
    long: `--LINE-NUMBERS --line-numbers --chop-long-lines --quit-if-one-screen --no-init
      --RAW-CONTROL-CHARS --raw-control-chars --squeeze-blank-lines --ignore-case --IGNORE-CASE
      --quit-at-eof --QUIT-AT-EOF --tabs= --window= --pattern=`,
  },
  more: { flags: "dflcpsu", valued: "n", digits: true },
  // Without `-l`, `-o` and `-X` (they run a program).
  fd: {
    flags: "HIusigFLap01q",
    valued: "deEtjcS",
    long: `--hidden --no-ignore --no-ignore-vcs --no-ignore-parent --unrestricted --case-sensitive
      --ignore-case --glob --regex --fixed-strings --and= --absolute-path --follow --full-path
      --print0 --max-depth= --min-depth= --exact-depth= --exclude= --prune --type= --extension=
      --size= --changed-within= --changed-before= --newer= --older= --color= --threads=
      --max-results= --quiet --show-errors --base-directory= --search-path= --one-file-system`,
  },
  // Without `--pre`, `--hostname-bin` and `-z` (they run a program).
  rg: {
    flags: ".0FHILNPSUVabchilnopqsuvwx",
    valued: "ABCEMTdefgjmrt",
    long: `--hidden --no-hidden --null --null-data --fixed-strings --no-fixed-strings
      --with-filename --no-filename --follow --no-follow --pcre2 --no-pcre2 --smart-case
      --case-sensitive --ignore-case --multiline --multiline-dotall --text --byte-offset --count
      --count-matches --files --files-with-matches --files-without-match --line-number
      --no-line-number --only-matching --pretty --quiet --unrestricted --invert-match --word-regexp
      --line-regexp --heading --no-heading --json --vimgrep --stats --trim --no-trim --column
      --no-column --crlf --no-ignore --no-ignore-vcs --no-ignore-parent --no-ignore-dot
      --no-ignore-exclude --no-ignore-files --no-ignore-global --no-ignore-messages --no-messages
      --no-config --no-unicode --passthru --one-file-system --glob-case-insensitive --type-list
      --include-zero --max-columns-preview --mmap --no-mmap --line-buffered --no-require-git
      --debug --version --help --binary --no-context-separator --stop-on-nonmatch
      --after-context= --before-context= --context= --context-separator= --color= --colors=
      --encoding= --engine= --file= --regexp= --glob= --iglob= --ignore-file= --max-columns=
      --max-count= --max-depth= --max-filesize= --pre-glob= --path-separator= --replace= --sort=
      --sortr= --threads= --type= --type-not= --type-add= --type-clear=
      --field-context-separator= --field-match-separator=`,
  },
  date: {
    flags: "uRj",
    valued: "dfrvz",
    attached: "I",
    long: `--date= --file= --reference= --utc --universal --iso-8601[=] --rfc-3339= --rfc-email
      --debug --resolution`,
  },
  // Without `-C` (writes), `-z` (runs decompressors) and `-S` (turns its sandbox off).
  file: {
    flags: "bhikILNnrsvE0",
    valued: "mfFeP",
    long: `--brief --mime --mime-type --mime-encoding --dereference --no-dereference --keep-going
      --no-pad --raw --separator= --magic-file= --files-from= --special-files --extension
      --version`,
  },
  // Without `-l` (runs `pr`).
  diff: {
    flags: "abBdeEinNpqrsTtuwyZc",
    valued: "CFILSUWxX",
    long: `--brief --recursive --unified[=] --context[=] --ignore-all-space --ignore-space-change
      --ignore-trailing-space --ignore-tab-expansion --ignore-blank-lines --ignore-case
      --ignore-matching-lines= --new-file --unidirectional-new-file --text --side-by-side
      --suppress-common-lines --left-column --color[=] --exclude= --exclude-from= --width= --label=
      --strip-trailing-cr --report-identical-files --minimal --no-dereference --normal
      --show-c-function --show-function-line= --expand-tabs --initial-tab --speed-large-files`,
  },
};

/** `find`'s tests, options and actions that only read or print. Every other `-word` is refused. */
const FIND_WORDS = new Set(
  `-H -L -P -E -O0 -O1 -O2 -O3 -a -and -o -or -not -amin -anewer -atime -cmin -cnewer -ctime
  -daystart -depth -d -empty -executable -false -follow -fstype -gid -group -ignore_readdir_race
  -ilname -iname -inum -ipath -iregex -iwholename -links -lname -ls -maxdepth -mindepth -mmin
  -mount -mtime -name -newer -nogroup -noleaf -nouser -path -perm -print -print0 -printf -prune
  -quit -readable -regex -regextype -samefile -size -true -type -uid -used -user -wholename
  -writable -xdev -xtype --`.split(/\s+/),
);
/** `-mtime -7`, `-size -10k`, `-newermt`: a number, or `-newer` with its two letters. */
const FIND_VALUE = /^(-\d+[a-zA-Z]?|-newer[aBcm][aBcmt])$/;

/** `/O file` and `/T folder` of Windows' own `sort.exe`, in any length it accepts. */
const WINDOWS_SORT_WRITES =
  /^\/\/?(o(u(t(p(ut?)?)?)?)?|t(e(m(p(o(r(a(ry?)?)?)?)?)?)?)?)(?![a-z0-9])/i;

/** The conversions in a `printf` format: flags, width and precision, then the letter. */
const CONVERSION = /%([^a-zA-Z%]*)[hlLqjzt]*([a-zA-Z])/g;

/**
 * `printf` can set a shell variable, and so what a later name on the line runs: with `-v NAME`,
 * with `%n` (stores a count), and in zsh with a value for a number, which it evaluates
 * (`printf %d PATH=0`).
 */
function printfDenial(args: string[]): string | undefined {
  const refused = "printf may not set a variable in a read-only session";
  const [format, ...values] = args[0] === "--" ? args.slice(1) : args;
  if (format === undefined) return undefined;
  if (format.startsWith("-") && args[0] !== "--") return refused;
  const conversions = [...format.replaceAll("%%", "").matchAll(CONVERSION)];
  if (conversions.some(([, flags, letter]) => letter === "n" || flags?.includes("*"))) {
    return refused;
  }
  // The format is used again until every value is.
  const evaluated = values.some((value, at) => {
    const letter = conversions[at % conversions.length]?.[2] ?? "s";
    return !/[sbcq]/.test(letter) && !/^[+-]?[\d.]+$/.test(value);
  });
  return evaluated ? refused : undefined;
}

function findDenial(args: string[]): string | undefined {
  const word = args.find((a) => /^-./.test(a) && !FIND_WORDS.has(a) && !FIND_VALUE.test(a));
  return word && `find ${word} is not an option the read-only check knows`;
}

/**
 * Why `<name> <args>` would write or run something, or undefined: for the programs above, an option
 * that isn't listed; for `uniq`, a second file (it is written); for `date`, a time to set. `args`
 * keep their case.
 */
export function writingOptionDenial(name: string, args: string[]): string | undefined {
  const refused = (what: string) => `${name} ${what} is not allowed in a read-only session`;
  if (name === "find") return findDenial(args);
  if (name === "printf") return printfDenial(args);
  if (!Object.hasOwn(PROGRAMS, name)) return undefined;
  const read = readOptions(name, args, PROGRAMS[name] as KnownOptions);
  if (read.refused !== undefined) return read.refused;
  const { operands } = read;
  switch (name) {
    case "uniq": {
      // BSD's `uniq` takes no options after the file: `uniq in -c` writes a file `-c`.
      const file = args.indexOf(operands[0] ?? "");
      const after = file >= 0 && args.slice(file + 1).some((a) => a.startsWith("-"));
      return operands.length > 1 || after ? refused("with words after the file") : undefined;
    }
    case "date":
      return operands.some((a) => !a.startsWith("+")) ? refused("with a date to set") : undefined;
    case "sort": {
      const writes = operands.find((a) => WINDOWS_SORT_WRITES.test(a));
      return writes && refused(writes.split(":")[0] as string);
    }
    case "tree":
      // Older versions take the value of `-Ix` from the next word, and `x` as more options.
      return args.some((a) => /^-[a-zA-Z]*?([PI].|L(?!\d*$))/.test(a))
        ? refused("with a value in the same word as its option")
        : undefined;
    case "less":
    case "more": {
      // `+command` runs one of the pager's own commands, `!sh` among them.
      const command = args.find((a) => a.startsWith("+"));
      return command && refused(command);
    }
  }
  return undefined;
}

/** True for programs whose options are checked, so a pattern must not turn into one. */
export function optionSensitive(name: string): boolean {
  return Object.hasOwn(PROGRAMS, name) || ["find", "printf", "git", "gh", "sed"].includes(name);
}

/** True when `arg` names `long`, exactly or by an abbreviation (`--out` for `--output`). */
export function matchesLong(arg: string, long: string): boolean {
  if (!arg.startsWith("--")) return false;
  const name = (arg.split("=")[0] ?? "").toLowerCase();
  return name.length > 2 && long.startsWith(name);
}
