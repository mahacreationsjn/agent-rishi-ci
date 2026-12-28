import type { RiskAssessment } from "./assessment";
import { binName, unwrap } from "./command-words";
import { dataWrites } from "./data-writes";
import { gitCommand } from "./git-options";
import { interpreter } from "./inline-code";
import { moveTo } from "./locations";
import type { PathContext } from "./paths";
import { codeOf } from "./ran-scripts";
import { SEARCHES } from "./search-words";
import { asPath, braceAlternatives, DATA, LISTS, runsOnFound } from "./secrets";
import { type SimpleCommand, wordPaths } from "./shell";
import type { Feed } from "./stdin-scripts";
import { toolWrites } from "./write-tools";

/**
 * Finding the files one shell command writes, for files whose every write is judged (agents'
 * allow-lists, `./agent-permissions`; Agent Rishi's project config, `./project-config`).
 */

/**
 * PowerShell's filters, which only pass on what they get. A block they are given
 * (`Where-Object { … }`) is judged by the commands in it.
 */
const PS_FILTERS = [
  ...["where-object", "where", "?", "select-object", "sort-object", "group-object"],
  ...["measure-object", "format-table", "format-list", "out-string", "test-path"],
];

/** Commands that only read, list, search, delete or move between folders: none writes one. */
const NO_WRITE = new Set([
  ...DATA,
  ...SEARCHES,
  ...PS_FILTERS,
  "cat",
  "type",
  "get-content",
  "gc",
  "head",
  "tail",
  "less",
  "more",
  "bat",
  "wc",
  "diff",
  "cmp",
  "file",
  "jq",
  "cd",
  "pushd",
  "chdir",
  "set-location",
  "sl",
  "push-location",
  "mkdir",
  "md",
  "rm",
  "rmdir",
  "del",
  "erase",
  "rd",
  "remove-item",
  "ri",
  "unlink",
]);

/** Git commands that write files named in their arguments. */
const GIT_WRITES = new Set(["checkout", "checkout-index", "restore", "mv"]);

/** Whether the command may write the paths its arguments name. */
function writesArguments(bin: string, args: readonly string[]): boolean {
  // `find -fprintf` and `tree -o` write what they list.
  if (LISTS.has(bin)) return runsOnFound(bin, args) || toolWrites(bin, [...args]).length > 0;
  if (NO_WRITE.has(bin)) return false;
  if (bin !== "git") return true;
  return GIT_WRITES.has(gitCommand(args).sub);
}

/** How `commandWrite` judges what a command writes. */
export interface WriteChecks {
  /** The verdict on writing this path from `at`, or undefined when it isn't one of the files. */
  write: (path: string, at: PathContext) => RiskAssessment | undefined;
  /** The verdict on inline code (`node -e`, `[IO.File]::…`) that names one of the files. */
  mention: (code: string) => RiskAssessment | undefined;
  /** The verdict on a write whose paths can't be known (an archive, a patch from stdin). */
  unknown?: (what: string) => RiskAssessment | undefined;
  /** Where relative paths start. */
  ctx: PathContext;
}

/**
 * One simple command's write of a file `checks` cares about: a redirect onto one, inline code
 * that names one (`node -e`, `python -c`, a PowerShell `[IO.File]::WriteAllText(…)`), or an
 * argument that is one, for any command that may write its arguments (`tee`, `cp`, `mv`,
 * `sed -i`, `dd of=<file>`, `Set-Content`, `Copy-Item`, `git checkout -- <file>`, ...). Reads,
 * searches, listings and deletions don't count.
 */
export function commandWrite(
  cmd: SimpleCommand,
  checks: WriteChecks,
  feed: Feed = {},
): RiskAssessment | undefined {
  for (const target of cmd.writes) {
    const found = checks.write(target, checks.ctx);
    if (found) return found;
  }
  const { tokens, chdir } = unwrap(cmd.words);
  const bin = binName(tokens[0]);
  const args = tokens.slice(1);
  if (interpreter(bin) !== undefined || tokens[0]?.startsWith("[")) {
    // Also code on its input (`python - <<EOF`).
    const named = checks.mention([...tokens, ...codeOf(cmd, feed, checks.ctx).code].join(" "));
    if (named) return named;
  }
  // Where `env -C dir`, `sudo -D dir` or `git -C dir` works.
  const folders = [...chdir, ...(bin === "git" ? gitCommand(args).folders : [])];
  const at = folders.reduce((here, dir) => moveTo(dir, here), checks.ctx);
  const data = dataWrites(bin, args, at);
  if (data === "unknown") {
    const found = checks.unknown?.(tokens.join(" "));
    if (found) return found;
  } else if (data) {
    for (const path of data.paths) {
      const found = checks.write(path, at);
      if (found) return found;
    }
  }
  if (!writesArguments(bin, args)) return undefined;
  for (const arg of args) {
    for (const word of wordPaths(cmd, arg)) {
      for (const alt of braceAlternatives(word)) {
        // `dd`'s operands are `name=value`: `of=` names the file it writes, `if=` one it reads.
        if (bin === "dd" && !/^of=./i.test(alt)) continue;
        const path = bin === "dd" ? alt.slice(3) : asPath(alt);
        const found = path === undefined ? undefined : checks.write(path, at);
        if (found) return found;
      }
    }
  }
  return undefined;
}
