import { type KnownOptions, type ReadOptions, readOptions } from "./read-only-options";

/**
 * Read-only rules for `git` (§11.2): the subcommands that only read, each with the options it may
 * be given, spelled in full. Anything else is refused: an option that writes a file
 * (`git diff --output=f`), runs a program (`git grep -O<pager>`, `--ext-diff`), creates a ref
 * (`git branch <name>`), or that this check doesn't know.
 */

/** Options before the subcommand that only change what is shown. `-C` and `-c` are read apart. */
const GLOBAL_FLAGS = new Set([
  "--no-pager",
  "-P",
  "--no-optional-locks",
  "--no-replace-objects",
  "--no-lazy-fetch",
  "--no-advice",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
]);

/**
 * `git -c key=value` is allowed only for settings of what is shown, with a plain value: others
 * name a program, or allow a transport that runs one (`protocol.ext.allow=always`).
 */
const SAFE_GIT_CONFIG = [
  /^(color|column|advice|log|status|diff|blame|branch|tag|format|grep|rerere|merge|submodule)\.(?![a-z0-9.-]*(external|textconv|command|cmd|program|driver|editor|pager|tool)=)[a-z0-9.-]+=(false|true|never|always|auto|0|1)?$/i,
  /^core\.(quotepath|abbrev|autocrlf|safecrlf|longpaths|precomposeunicode|ignorecase|filemode|symlinks|optionallocks|preloadindex|untrackedcache)=(false|true|auto|0|1)?$/i,
  /^core\.pager=(cat)?$/i,
  /^pager\.[a-z0-9-]+=(cat|false|0)?$/i,
  /^core\.fsmonitor=(false|0)$/i,
  /^(commit|tag)\.gpgsign=false$/i,
];

/** A remote that git hands to a helper program: `ext::sh -c …` runs a command. */
const HELPER_REMOTE = /^[a-z0-9][a-z0-9+.-]*::/i;

const DIFF_LONG = `--patch --no-patch --unified= --raw --patch-with-raw --patch-with-stat
  --indent-heuristic --no-indent-heuristic --minimal --patience --histogram --anchored=
  --diff-algorithm= --stat[=] --compact-summary --numstat --shortstat --dirstat[=] --cumulative
  --summary --name-only --name-status --submodule[=] --color[=] --no-color --color-moved[=]
  --no-color-moved --color-moved-ws= --word-diff[=] --word-diff-regex= --color-words[=]
  --no-renames --rename-empty --no-rename-empty --check --ws-error-highlight= --full-index
  --binary --abbrev[=] --no-abbrev --break-rewrites[=] --find-renames[=] --find-copies[=]
  --find-copies-harder --irreversible-delete --diff-filter= --pickaxe-all --pickaxe-regex
  --find-object= --skip-to= --rotate-to= --relative[=] --no-relative --text --ignore-cr-at-eol
  --ignore-space-at-eol --ignore-space-change --ignore-all-space --ignore-blank-lines
  --ignore-matching-lines= --inter-hunk-context= --function-context --exit-code --quiet
  --no-ext-diff --textconv --no-textconv --ignore-submodules[=] --src-prefix= --dst-prefix=
  --no-prefix --default-prefix --line-prefix= --ita-invisible-in-index --cached --staged
  --merge-base --output-indicator-new= --output-indicator-old= --output-indicator-context= --cc
  --combined-all-paths --diff-merges= --remerge-diff --no-diff-merges --theirs --ours --base
  --no-index`;

// Without `--show-signature` and `--alternate-refs`: they run a program the settings name.
const LOG_LONG = `--oneline --pretty[=] --format= --abbrev-commit --no-abbrev-commit --encoding=
  --expand-tabs[=] --no-expand-tabs --notes[=] --no-notes --follow --decorate[=] --no-decorate
  --decorate-refs= --decorate-refs-exclude= --source --mailmap --no-mailmap --use-mailmap
  --full-diff --log-size --max-count= --skip= --since= --after= --until= --before=
  --since-as-filter= --author= --committer= --grep-reflog= --grep= --all-match --invert-grep
  --regexp-ignore-case --basic-regexp --extended-regexp --fixed-strings --perl-regexp
  --remove-empty --merges --no-merges --min-parents= --max-parents= --no-min-parents
  --no-max-parents --first-parent --exclude-first-parent-only --not --all --branches[=] --tags[=]
  --remotes[=] --glob= --exclude= --exclude-hidden= --reflog --single-worktree --ignore-missing
  --bisect --cherry-mark --cherry-pick --left-only --right-only --cherry --walk-reflogs --merge
  --boundary --simplify-by-decoration --show-pulls --full-history --dense --sparse
  --simplify-merges --ancestry-path[=] --date-order --author-date-order --topo-order --reverse
  --no-walk[=] --do-walk --relative-date --date= --parents --children --left-right --graph
  --no-graph --show-linear-break[=] --count --no-commit-id --root --clear-decorations`;

const DIFF: KnownOptions = {
  flags: "puszRabwWcmt",
  valued: "SGOIUl",
  attached: "BMCDX",
  long: DIFF_LONG,
};
const LOG: KnownOptions = {
  flags: "puszRabwWcmtiEFPqgr",
  valued: "SGOIUlnL",
  attached: "BMCDX",
  digits: true,
  long: `${DIFF_LONG} ${LOG_LONG}`,
};

/** Options that make `git branch`, `git tag` and `git for-each-ref` list the matching refs. */
const REF_FILTERS = "--contains=? --no-contains=? --merged=? --no-merged=? --points-at=";
const REF_SHOW = "--sort= --format= --color[=] --no-color --ignore-case --omit-empty";

const SUBCOMMANDS: Record<string, KnownOptions> = {
  status: {
    flags: "sbvz",
    attached: "u",
    long: `--short --branch --show-stash --porcelain[=] --long --verbose --untracked-files[=]
      --ignore-submodules[=] --ignored[=] --column[=] --no-column --ahead-behind
      --no-ahead-behind --renames --no-renames --find-renames[=]`,
  },
  log: LOG,
  show: LOG,
  whatchanged: LOG,
  diff: { ...DIFF, digits: true },
  "range-diff": { ...LOG, long: `${LOG.long} --creation-factor= --no-dual-color` },
  "rev-list": { ...LOG, long: `${LOG.long} --objects --objects-edge --disk-usage --header` },
  shortlog: {
    flags: "snecEFPi",
    attached: "w",
    long: `${LOG_LONG} --summary --numbered --email --group=`,
  },
  reflog: LOG,
  stash: {
    ...LOG,
    long: `${LOG.long} --include-untracked --only-untracked`,
  },
  blame: {
    flags: "bltfnsepwc",
    valued: "LS",
    attached: "MC",
    long: `--root --show-stats --reverse --first-parent --porcelain --line-porcelain
      --incremental --encoding= --contents= --date= --ignore-rev= --ignore-revs-file=
      --color-lines --color-by-age --score-debug --show-name --show-number --show-email
      --abbrev= --since=`,
  },
  grep: {
    flags: "aiIvwhHEGFPlLzcnopWqr",
    valued: "efABCm",
    digits: true,
    long: `--cached --no-index --untracked --no-exclude-standard --exclude-standard
      --recurse-submodules --text --ignore-case --textconv --no-textconv --max-depth= --recursive
      --no-recursive --word-regexp --invert-match --full-name --extended-regexp --basic-regexp
      --perl-regexp --fixed-strings --line-number --column --files-with-matches --name-only
      --files-without-match --null --only-matching --count --color[=] --no-color --break --heading
      --show-function --context= --after-context= --before-context= --function-context
      --max-count= --threads= --and --or --not --all-match --quiet`,
  },
  "ls-files": {
    flags: "cdmoiuskztvfr",
    valued: "xX",
    long: `--cached --deleted --modified --others --ignored --stage --unmerged --killed --directory
      --no-empty-directory --eol --deduplicate --exclude= --exclude-from=
      --exclude-per-directory= --exclude-standard --error-unmatch --with-tree= --full-name
      --recurse-submodules --abbrev[=] --debug --format= --sparse`,
  },
  "ls-tree": {
    flags: "drtlz",
    long: `--name-only --name-status --object-only --full-name --full-tree --format= --abbrev[=]
      --long`,
  },
  // Without `--upload-pack` and `--exec`: they name a program to run.
  "ls-remote": {
    flags: "htqb",
    long: `--heads --branches --tags --refs --quiet --exit-code --get-url --symref --sort=`,
  },
  "rev-parse": {
    flags: "q",
    long: `--git-dir --git-common-dir --absolute-git-dir --git-path= --path-format= --show-toplevel
      --show-prefix --show-cdup --show-superproject-working-tree --abbrev-ref[=] --short[=]
      --verify --symbolic --symbolic-full-name --is-inside-work-tree --is-inside-git-dir
      --is-bare-repository --is-shallow-repository --show-object-format[=] --all --branches[=]
      --tags[=] --remotes[=] --glob= --exclude= --quiet --not --revs-only --no-revs --flags
      --no-flags --default= --since= --until= --disambiguate=`,
  },
  describe: {
    long: `--tags --all --always --abbrev= --dirty[=] --broken[=] --contains --long --exact-match
      --match= --exclude= --first-parent --candidates= --debug`,
  },
  // Without `--filters`, which runs the filter programs the settings name.
  "cat-file": {
    flags: "tspez",
    long: `--batch[=] --batch-check[=] --batch-all-objects --unordered --follow-symlinks --buffer
      --textconv --path= --allow-unknown-type`,
  },
  "merge-base": { flags: "a", long: "--all --octopus --independent --is-ancestor --fork-point" },
  "name-rev": {
    long: "--tags --refs= --exclude= --all --name-only --no-undefined --always --annotate-stdin",
  },
  "for-each-ref": {
    long: `--count= ${REF_FILTERS} ${REF_SHOW} --exclude= --include-root-refs`,
  },
  "show-ref": {
    flags: "dsq",
    long: `--head --heads --branches --tags --dereference --hash[=] --verify --exists --abbrev[=]
      --quiet`,
  },
  "check-ignore": {
    flags: "vqzn",
    long: "--verbose --quiet --stdin --non-matching --no-index",
  },
  "check-attr": { flags: "az", long: "--all --cached --source= --stdin" },
  "count-objects": { flags: "vH", long: "--verbose --human-readable" },
  cherry: { flags: "v", long: "--verbose --abbrev[=]" },
  version: { long: "--build-options" },
  branch: {
    flags: "avrqi",
    long: `--all --verbose --remotes --list --show-current --abbrev= --no-abbrev --column[=]
      --no-column --quiet ${REF_FILTERS} ${REF_SHOW}`,
  },
  tag: {
    flags: "li",
    attached: "n",
    long: `--list --column[=] --no-column ${REF_FILTERS} ${REF_SHOW}`,
  },
  remote: { flags: "vn", long: "--verbose --all --push" },
  worktree: { flags: "vz", long: "--verbose --porcelain --expire=" },
  config: {
    flags: "lz",
    valued: "f",
    long: `--get --get-all --get-regexp --get-urlmatch --get-color --get-colorbool --list --global
      --system --local --worktree --file= --blob= --show-origin --show-scope --name-only --null
      --type= --no-type --bool --int --bool-or-int --path --includes --no-includes --default= --all
      --regexp --value= --fixed-value --url=`,
  },
};

/** The words after a subcommand that has commands of its own, which only read. */
const READING_WORDS: Record<string, { words: Set<string>; bare: boolean }> = {
  remote: { words: new Set(["show", "get-url"]), bare: true },
  worktree: { words: new Set(["list"]), bare: false },
  stash: { words: new Set(["list", "show"]), bare: false },
};
/** `git reflog <ref>` shows that ref's log; these words change it. */
const REFLOG_WRITES = new Set(["expire", "delete", "drop", "write"]);

/** Subcommands whose operands name refs or settings: a pattern could add one that writes. */
const NO_PATTERNS = new Set(["branch", "tag", "config", "remote", "worktree", "stash", "reflog"]);

const LISTS_REFS = new Set([
  "--list",
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
]);

/** Why `git branch|tag` with these options and names changes refs, or undefined when it lists. */
function refDenial(
  sub: "branch" | "tag",
  read: Extract<ReadOptions, { operands: string[] }>,
): string | undefined {
  const { options, operands } = read;
  // `-l` listed nothing in older versions of `git branch`: it made a branch with a log.
  const lists = options.some(
    ({ name }) => LISTS_REFS.has(name) || (sub === "tag" && (name === "-l" || name === "-n")),
  );
  return operands.length > 0 && !lists ? `git ${sub} <name> creates a ${sub}` : undefined;
}

/** `git config` reads with a reading option or word, or when only one setting is named. */
function configDenial(read: Extract<ReadOptions, { operands: string[] }>): string | undefined {
  const { options, operands } = read;
  const reads = options.some(({ name }) => /^(--get(-.+)?|--list|-l)$/.test(name));
  if (reads || operands[0] === "get" || operands[0] === "list") return undefined;
  // `git config edit` and `unset` are commands; a setting always has a dot.
  return operands.length === 1 && operands[0]?.includes(".")
    ? undefined
    : "Only reading git config is allowed";
}

/** Where the subcommand is in `args`, or why the options before it are refused. */
function findSubcommand(args: readonly string[]): number | string {
  for (let i = 0; i < args.length; i += 1) {
    const option = args[i] as string;
    if (!option.startsWith("-")) return i;
    if (GLOBAL_FLAGS.has(option)) continue;
    if (option === "--version" && args.length === 1) return i;
    const value = args[i + 1];
    if (option === "-C" && value && !value.startsWith("-")) i += 1;
    else if (option === "-c") {
      if (!SAFE_GIT_CONFIG.some((safe) => safe.test(value ?? ""))) {
        return "git -c with this setting is not allowed in a read-only session";
      }
      i += 1;
    } else return `git ${option} is not allowed in a read-only session`;
  }
  return "git without a command is not allowed in a read-only session";
}

/** True when `git <args>` takes operands that must not come from a pattern (`feat*`). */
export function gitRefusesPatterns(args: readonly string[]): boolean {
  const at = findSubcommand(args);
  return typeof at === "string" || NO_PATTERNS.has(args[at] as string);
}

/** Why `git <args>` is refused in a read-only session. `args` keep their case. */
export function gitDenial(args: readonly string[]): string | undefined {
  const at = findSubcommand(args);
  if (typeof at === "string") return at;
  const sub = args[at] as string;
  if (sub === "--version") return undefined;
  if (!Object.hasOwn(SUBCOMMANDS, sub)) return `git ${sub} may change the repository`;
  let rest = args.slice(at + 1);
  const reading = Object.hasOwn(READING_WORDS, sub) ? READING_WORDS[sub] : undefined;
  if (reading) {
    // The word comes first, but `git remote -v show` is fine too.
    const word = rest.findIndex((a) => !a.startsWith("-"));
    if (word < 0 && !reading.bare) return `git ${sub} may change the repository`;
    if (word >= 0) {
      if (!reading.words.has(rest[word] as string)) {
        return `git ${sub} ${rest[word]} may change the repository`;
      }
      rest = rest.filter((_, i) => i !== word);
    }
  }
  const read = readOptions(`git ${sub}`, rest, SUBCOMMANDS[sub] as KnownOptions);
  if (read.refused !== undefined) return read.refused;
  const { operands } = read;
  if ((sub === "ls-remote" || sub === "remote") && operands.some((a) => HELPER_REMOTE.test(a))) {
    return `git ${sub} with a remote helper runs a program, which is not allowed in a read-only session`;
  }
  if (sub === "branch" || sub === "tag") return refDenial(sub, read);
  if (sub === "config") return configDenial(read);
  if (sub === "reflog" && REFLOG_WRITES.has(operands[0] ?? "")) {
    return `git reflog ${operands[0]} changes the repository`;
  }
  return undefined;
}
