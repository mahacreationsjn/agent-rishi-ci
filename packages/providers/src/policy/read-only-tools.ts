import { type KnownOptions, readOptions } from "./read-only-options";

/**
 * Read-only rules for `gh` and `sed` (§11.2): which of their forms only read. Used by the
 * read-only allowlist; each returns why a command is refused, or undefined. Git's rules are in
 * `./read-only-git`.
 */

/** `gh` command groups whose reading verbs may run (extensions and other groups may not). */
const GH_GROUPS = new Set([
  "pr",
  "issue",
  "repo",
  "run",
  "workflow",
  "release",
  "gist",
  "label",
  "project",
  "ruleset",
  "cache",
  "org",
  "secret",
  "variable",
]);
/** `gh <group> <verb>` verbs that only read. */
const READ_ONLY_GH = new Set(["view", "list", "status", "diff", "checks"]);
const GH_SEARCHES = new Set(["issues", "prs", "repos", "code", "commits"]);

/** Flags of the reading verbs. Not `--web`, which starts a browser. */
const GH_READING: KnownOptions = {
  flags: "cdv",
  valued: "RLsSlaABHqtbuejo",
  long: `--repo= --limit= --json= --jq= --template= --state= --search= --label= --author=
    --assignee= --base= --head= --draft --app= --mention= --milestone= --comments --log
    --log-failed --job= --verbose --exit-status --attempt= --workflow= --branch= --user= --event=
    --status= --commit= --created= --all --yaml --ref= --name-only --patch --color= --required
    --watch --fail-fast --interval= --owner= --closed --format= --visibility= --language= --topic=
    --source --fork --archived --no-archived --key= --order= --sort= --env= --org= --public
    --secret --files --raw --filename= --exclude= --exclude-drafts --exclude-pre-releases
    --conflict-status --parents --default`,
};

const GH_SEARCH: KnownOptions = {
  valued: "RLqt",
  long: `--repo= --limit= --json= --jq= --template= --state= --label= --author= --assignee=
    --owner= --app= --base= --head= --draft --checks= --review= --review-requested= --reviewed-by=
    --merged --merged-at= --closed= --created= --updated= --comments= --commenter= --involves=
    --mentions= --milestone= --project= --reactions= --interactions= --team-mentions= --match=
    --visibility= --language= --topic= --archived --locked --include-prs --no-assignee --no-label
    --no-milestone --no-project --sort= --order= --extension= --filename= --size= --stars=
    --forks= --followers= --license= --include-forks= --good-first-issues= --help-wanted-issues=
    --number-topics= --hash= --parent= --tree= --merge --author-date= --author-email=
    --author-name= --committer= --committer-date= --committer-email= --committer-name=`,
};

/** `gh api` without the flags that send a body (`-f`, `-F`, `--input`). */
const GH_API: KnownOptions = {
  flags: "i",
  valued: "XHqtp",
  long: `--method= --header= --jq= --template= --preview= --paginate --slurp --include --cache=
    --hostname= --silent --verbose`,
};
/** Headers that only choose the answer's form. Others may turn a GET into a change. */
const GH_HEADER = /^(accept|x-github-api-version)\s*:/i;

const GH_REFUSED =
  "Only read-only gh commands are allowed (view, list, status, diff, checks, search, GET api)";
const GH_GET = "Only GET requests with gh api are allowed in a read-only session";

/**
 * Why `gh <args>` is refused in a read-only session. The group and its verb come first, after at
 * most `-R <repo>`: gh looks for them past flags it doesn't know, and skips those with the next
 * word.
 */
export function ghDenial(args: readonly string[]): string | undefined {
  let at = 0;
  if ((args[0] === "-R" || args[0] === "--repo") && !args[1]?.startsWith("-")) at = 2;
  else if (args[0]?.startsWith("--repo=")) at = 1;
  const group = args[at] ?? "";
  const verb = args[at + 1] ?? "";
  if (group === "--version" && args.length === 1) return undefined;
  if (group === "api") return ghApiDenial(args.slice(at + 1));
  if (group === "status") {
    return readGh("gh status", args.slice(at + 1), {
      valued: "oe",
      long: "--org= --exclude=",
    });
  }
  if (group === "search" && GH_SEARCHES.has(verb)) {
    return readGh(`gh search ${verb}`, args.slice(at + 2), GH_SEARCH);
  }
  if (!GH_GROUPS.has(group) || !READ_ONLY_GH.has(verb)) return GH_REFUSED;
  return readGh(`gh ${group} ${verb}`, args.slice(at + 2), GH_READING);
}

function readGh(label: string, args: readonly string[], known: KnownOptions): string | undefined {
  // A letter means another flag in another command, so each stands alone (`-L 5`, `-L5`).
  const joined = args.find((a) => /^-[^-]./.test(a) && !/^-[a-zA-Z]\d+$/.test(a));
  if (joined && !/^-\d+$/.test(joined)) {
    return `${label} ${joined} is not allowed in a read-only session; write each flag on its own`;
  }
  return readOptions(label, args, known).refused;
}

function ghApiDenial(args: readonly string[]): string | undefined {
  const read = readOptions("gh api", args, GH_API);
  if (read.refused !== undefined) return `${GH_GET}: ${read.refused}`;
  for (const { name, value = "" } of read.options) {
    if ((name === "-X" || name === "--method") && value.toUpperCase() !== "GET") return GH_GET;
    if ((name === "-H" || name === "--header") && !GH_HEADER.test(value)) return GH_GET;
  }
  return undefined;
}

/** `sed` without `-i`/`-I` (edit in place), `-f` (a script file) and `-l` (GNU and BSD differ). */
const SED: KnownOptions = {
  flags: "nErsuz",
  valued: "e",
  long: `--quiet --silent --regexp-extended --separate --unbuffered --null-data --posix --debug
    --sandbox --expression=`,
};

const ADDRESS = String.raw`(?:\d+|\$|/(?:[^/\\\n]|\\.)*/)`;
/** sed scripts that only print: `1,40p`, `/start/,/end/p`, `5q`, `$=`. */
const SED_PRINT = new RegExp(String.raw`^(?:${ADDRESS}(?:\s*,\s*(?:${ADDRESS}|\+\d+))?)?\s*[pq=]$`);
/** sed substitutions without the `w` (write) and `e` (execute) flags. */
const SED_SUBSTITUTE = /^s([^\w\s\\])(?:(?!\1)[^\\\n]|\\.)*\1(?:(?!\1)[^\\\n]|\\.)*\1[gip0-9]*$/i;

/**
 * Why `sed <args>` (with their case) is refused: only printing scripts may run. Scripts come from
 * `-e` and `--expression`, else from the first operand.
 */
export function sedDenial(args: readonly string[]): string | undefined {
  const read = readOptions("sed", args, SED);
  if (read.refused !== undefined) {
    return `sed may not edit files or read scripts in a read-only session: ${read.refused}`;
  }
  const given = read.options.filter(({ name }) => name === "-e" || name === "--expression");
  const scripts = given.length > 0 ? given.map((o) => o.value ?? "") : read.operands.slice(0, 1);
  const prints = (s: string) => SED_PRINT.test(s.trim()) || SED_SUBSTITUTE.test(s.trim());
  if (scripts.length === 0 || !scripts.every(prints)) {
    return "Only sed scripts that print (such as sed -n 1,40p) are allowed in a read-only session";
  }
  return undefined;
}
