import { statSync } from "node:fs";
/**
 * Files that tools write or change through their operands (§11.2), beside the copies, downloads
 * and item cmdlets the classifier already reads: `dd of=x`, `ln -s a x` (the link is what is
 * written), `install`, `rsync`, `unzip -d`, `chmod`, `chown` and `chgrp`, `sed -i`, `perl -pi`, `truncate`,
 * what a download, a sort or a patch saves (`curl -o x`, `wget -O x`, `sort -o x`, `patch -o x`),
 * the files a compressor replaces (`gzip x`), `mkfifo`, the database `sqlite3` opens, and git's
 * own outputs (`git clone url x`, `git worktree add x`, `git diff --output=x`,
 * `git format-patch -o x`, `git archive -o x`, `git config --file x`, `git submodule add url x`,
 * `git checkout-index --prefix=x`). The risk classifier judges each as a write.
 */
import { binName, DISCARD, unwrap } from "./command-words";
import { writesConfig } from "./git";
import { gitCommand } from "./git-options";
import { readParams, valuesOf } from "./item-writes";
import { type PathContext, resolveAgainst } from "./paths";
import { readSed } from "./sed";
import type { SimpleCommand } from "./shell";

/**
 * The value of `--name=value` or `--name value`, by any beginning of the name the tools take
 * (`--outp`), and of its short form: `-o value`, `-ovalue`, or at the end of a cluster (`-uo value`).
 */
function optionValues(args: string[], long: string, short?: string): string[] {
  const out: (string | undefined)[] = [];
  const cluster = short && new RegExp(`^-[a-zA-Z]*?${short.slice(1)}(.*)$`, "s");
  for (const [i, arg] of args.entries()) {
    if (arg === "--") break;
    if (arg.startsWith("--")) {
      const [name = "", ...bound] = arg.split("=");
      if (name !== long && !(name.length > 4 && long.startsWith(name))) continue;
      out.push(bound.length > 0 ? bound.join("=") : args[i + 1]);
    } else if (cluster) {
      const given = cluster.exec(arg);
      if (given) out.push(given[1] || args[i + 1]);
    }
  }
  return [...new Set(out)].filter((value): value is string => Boolean(value));
}

/** The words that aren't options, and not the values of the options in `valued`. */
function operands(args: string[], valued: readonly string[] = []): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--") return [...out, ...args.slice(i + 1)];
    if (valued.includes(arg)) i += 1;
    else if (!arg.startsWith("-") || arg === "-") out.push(arg);
  }
  return out;
}

/** True when `sed`'s words hold `-i` (`-i.bak`, a cluster such as `-ni`, `--in-place`). */
const editsInPlace = (args: string[]): boolean =>
  args.some((a) => /^--in-place(=|$)/.test(a) || /^-[a-zA-Z]*i/.test(a));

const INSTALL_VALUED = ["--mode", "--owner", "--group", "--suffix", "--target-directory"];
/** `rsync`'s options that take the next word. */
const RSYNC_VALUED = [
  ...["-e", "-f", "-B", "-M", "-T", "--rsh", "--filter", "--exclude", "--exclude-from"],
  ...["--include", "--include-from", "--files-from", "--rsync-path", "--temp-dir", "--log-file"],
  ...["--log-file-format", "--out-format", "--partial-dir", "--backup-dir", "--suffix", "--chmod"],
  ...["--chown", "--usermap", "--groupmap", "--compare-dest", "--copy-dest", "--link-dest"],
  ...["--max-size", "--min-size", "--max-delete", "--timeout", "--contimeout", "--port"],
  ...["--sockopts", "--password-file", "--bwlimit", "--block-size", "--info", "--debug"],
  ...["--modify-window", "--compress-level", "--skip-compress", "--write-batch", "--read-batch"],
];

/** The scripts `sed` is given: every `-e`, or its first operand. */
export function sedScripts(args: readonly string[]): string[] {
  const given = optionValues([...args], "--expression", "-e");
  if (given.length > 0 || args.some((a) => /^(-[a-zA-Z]*f$|--file)/.test(a))) return given;
  return operands([...args], ["-l", "--line-length"]).slice(0, 1);
}

/** The files `bin` writes or changes through its operands; none for other programs. */
export function toolWrites(bin: string, args: string[]): string[] {
  if (bin === "dd") {
    return args.filter((a) => /^of=./i.test(a)).map((a) => a.slice(3));
  }
  if (bin === "ln") {
    const into = optionValues(args, "--target-directory", "-t");
    const names = operands(args, ["-t", "--target-directory", "-S", "--suffix"]);
    // One name links it into the current folder; with more, the last is the link or its folder.
    return [...into, ...(names.length > 1 ? names.slice(-1) : [])];
  }
  if (bin === "chmod" || bin === "chown" || bin === "chgrp") {
    // The first operand is the mode or the owner, unless `--reference` gives it, or the mode
    // reads as an option (`chmod -w x`).
    const given = args.some(
      (a) => a.startsWith("--reference") || (bin === "chmod" && /^-[rwxXst]+$/.test(a)),
    );
    return operands(args, ["--reference"]).slice(given ? 0 : 1);
  }
  if (bin === "install" || bin === "rsync") {
    const into = optionValues(args, "--target-directory", bin === "install" ? "-t" : undefined);
    if (bin === "install") {
      const names = operands(args, ["-t", "-m", "-o", "-g", "-S", ...INSTALL_VALUED]);
      const makes = args.some((a) => a === "--directory" || /^-[a-zA-Z]*d/.test(a));
      // `install -d a b` makes every folder it names.
      return [...into, ...(makes ? names : names.length > 1 ? names.slice(-1) : [])];
    }
    const names = operands(args, RSYNC_VALUED);
    // Not another machine's folder (`rsync . host:dir`).
    const local = (name: string) => !/^[^/\\]{2,}:|^[^/\\]:(?![/\\])/.test(name);
    return [...into, ...(names.length > 1 ? names.slice(-1) : [])].filter(local);
  }
  if (bin === "unzip")
    return args.flatMap((a, i) => (a === "-d" && args[i + 1] ? [args[i + 1] as string] : []));
  if (bin === "truncate") return operands(args, ["-s", "--size", "-r", "--reference"]);
  if (bin === "sed") {
    const named = sedScripts(args).flatMap((script) => readSed(script).writes);
    if (!editsInPlace(args)) return named;
    // Letters after an `i` are its backup suffix (`-ie`), not `-e`.
    const scripted = args.some((a) => /^(-[a-hj-zA-Z]*[ef]|--expression|--file)/.test(a));
    const valued = ["-e", "-f", "--expression", "--file", "-l", "--line-length"];
    return [...named, ...operands(args, valued).slice(scripted ? 0 : 1)];
  }
  if ((bin === "perl" || bin === "ruby") && args.some((a) => IN_PLACE.test(a))) {
    return editedInPlace(args);
  }
  // `curl -o /dev/null` and `wget -O -` save nothing.
  const files = moreToolWrites(bin, args).filter((file) => file !== "-" && !DISCARD.test(file));
  return [...new Set(files)];
}

/** The values of short options (`-o x`, `-ox`, at the end of a cluster: `-sSLo x`). */
function shortValues(args: string[], letters: string): string[] {
  const out: string[] = [];
  for (const [i, arg] of args.entries()) {
    const at = /^-[a-zA-Z0-9#]+/.test(arg)
      ? [...arg].findIndex((c, k) => k > 0 && letters.includes(c))
      : -1;
    if (at < 0) continue;
    const value = arg.slice(at + 1) || args[i + 1];
    if (value !== undefined) out.push(value);
  }
  return out;
}

/** Compressors, which replace each file they are given unless they write to the output. */
const COMPRESSORS = /^(?:gzip|gunzip|xz|unxz|bzip2|bunzip2|zstd|unzstd|lz4|compress|uncompress)$/;

/**
 * The links `ln` makes, each with what it points at: `ln -s ~/x l`, `New-Item -ItemType
 * SymbolicLink -Path l -Target x`, cmd's `mklink /d l x`.
 */
export function linksOf(cmd: SimpleCommand, ctx: PathContext): { link: string; to: string }[] {
  const { tokens } = unwrap(cmd.words);
  const bin = binName(tokens[0]);
  const args = tokens.slice(1);
  if (bin === "mklink") {
    const [link, to] = args.filter((a) => !/^\/[dhj]$/i.test(a));
    return link && to ? [{ link, to }] : [];
  }
  if (bin === "new-item" || bin === "ni") {
    const { named, positional } = readParams(args);
    const kind = [...valuesOf(named, "itemtype"), ...valuesOf(named, "type")][0] ?? "";
    if (!/link|junction/i.test(kind)) return [];
    const link = [...valuesOf(named, "path"), ...positional][0];
    const to = [...valuesOf(named, "target"), ...valuesOf(named, "value")][0];
    return link && to ? [{ link, to }] : [];
  }
  if (bin !== "ln") return [];
  const [into] = optionValues(args, "--target-directory", "-t");
  const names = operands(args, ["-t", "--target-directory", "-S", "--suffix"]);
  const folder = into ?? (names.length > 1 ? names.at(-1) : undefined);
  const targets = into === undefined && names.length > 1 ? names.slice(0, -1) : names;
  return targets.flatMap((to) => {
    const base =
      to
        .replace(/[\\/]+$/, "")
        .split(/[\\/]/)
        .pop() ?? to;
    // Into a folder the link takes its target's name; a relative target starts where the link is.
    const link = folder ?? base;
    const from = /^(?:[/~$]|[a-z]:)/i.test(to) ? to : `${link}/../${to}`;
    const made = { link, to: from };
    const inFolder = existsFolder(resolveAgainst(link, ctx))
      ? [{ link: `${link}/${base}`, to }]
      : [];
    return folder === undefined ? [{ link, to }] : inFolder.length > 0 ? inFolder : [made];
  });
}

function existsFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** `sqlite3`'s options that take the next word. */
const SQLITE_VALUED = ["-cmd", "-init", "-separator", "-newline", "-nullvalue", "-vfs", "-maxsize"];

/** A dot-command that writes the file it names. */
const SQLITE_FILE =
  /^\s*\.(?:output|once|backup|save|clone|log|trace|excel|open)\s+(?:-\S+\s+)*(?:main\s+)?["']?([^\s"'|-][^\s"']*)/i;

/** The lines `sqlite3` is given to run: `-cmd` values and the words after the database. */
export function sqliteCommands(args: readonly string[]): string[] {
  const commands = args.filter((_, i) => /^--?cmd$/.test(args[i - 1] ?? ""));
  return [...commands, ...operands([...args], SQLITE_VALUED).slice(1)].flatMap((c) =>
    c.split("\n"),
  );
}

/** The archive `tar` writes when it packs (`tar -cf x`, `tar czf x`, `--file=x`). */
function packedFiles(args: string[]): string[] {
  const [first = ""] = args;
  const old = !first.startsWith("-");
  const clusters = args.filter((a, i) => (i === 0 && old) || /^-[a-zA-Z]/.test(a));
  const packs =
    clusters.some((a) => /[cru]/.test(a.replace(/[fbC].*$/, ""))) ||
    clusters.some((a) => /^-?[a-zA-Z]*f[a-zA-Z]*c/.test(a)) ||
    args.some((a) => /^--(?:cre|app|upd|conc|del)/.test(a));
  if (!packs) return [];
  const files = optionValues(args, "--file", "-f");
  // `tar czf x`: the letters' values follow in their order.
  if (old && first.includes("f")) {
    const before = [...first.slice(0, first.indexOf("f"))].filter((c) => "bC".includes(c)).length;
    files.push(args[1 + before] ?? "");
  }
  return files.filter((file) => file && file !== "-");
}

/** Downloads, sorters, patches, compressors, pipes and databases: the files they write. */
function moreToolWrites(bin: string, args: string[]): string[] {
  if (bin === "curl") {
    return [
      ...shortValues(args, "oDc"),
      ...[
        "--output",
        "--output-dir",
        "--dump-header",
        "--cookie-jar",
        "--trace",
        "--trace-ascii",
        "--stderr",
        "--etag-save",
        "--libcurl",
        "--hsts",
        "--alt-svc",
        "--ssl-sessions",
      ].flatMap((long) => optionValues(args, long)),
    ];
  }
  if (bin === "wget") {
    const longs = ["--output-document", "--directory-prefix", "--output-file", "--append-output"];
    return [...shortValues(args, "OPoa"), ...longs.flatMap((long) => optionValues(args, long))];
  }
  if (bin === "sort") return optionValues(args, "--output", "-o");
  if (bin === "patch") {
    const longs = ["--output", "--directory", "--reject-file"];
    const named = [...shortValues(args, "odr"), ...longs.flatMap((l) => optionValues(args, l))];
    // `patch file x.diff` changes `file`.
    const valued = ["-i", "-p", "-d", "-o", "-r", "-F", "-B", "-V", "-z", "-D", "-Y", "-g"];
    return [...named, ...operands(args, [...valued, "--input", ...longs]).slice(0, 1)];
  }
  if (bin === "find") {
    return args.flatMap((a, i) => (/^-f(?:print0?|printf|ls)$/.test(a) ? (args[i + 1] ?? []) : []));
  }
  if (bin === "tree") return optionValues(args, "--output", "-o");
  if (bin === "tar" || bin === "bsdtar" || bin === "gtar") return packedFiles(args);
  if (bin === "zip") return operands(args, ["-b", "-t", "-tt", "-n", "-P", "-x", "-i"]).slice(0, 1);
  if (COMPRESSORS.test(bin)) {
    // `-c`, `-t` and `-l` (also in a cluster, `-dc`) write no file.
    const reads = args.some(
      (a) => /^-[a-zA-Z0-9]*[ctl]/.test(a) || /^--(stdout|test|list)$/.test(a),
    );
    const out = bin === "zstd" || bin === "lz4" ? optionValues(args, "--output", "-o") : [];
    return reads ? out : [...out, ...operands(args, ["-S", "--suffix", "-T", "-M", "-o"])];
  }
  if (bin === "mkfifo" || bin === "mknod") {
    const names = operands(args, ["-m", "--mode", "-Z", "--context"]);
    return bin === "mknod" ? names.slice(0, 1) : names;
  }
  if (bin === "sqlite3") {
    const files = sqliteCommands(args).flatMap((line) => SQLITE_FILE.exec(line)?.[1] ?? []);
    if (args.some((a) => /^--?readonly$/.test(a))) return files;
    // The database is its first operand; `:memory:` and none are no file.
    const [db] = operands(args, SQLITE_VALUED);
    return db && !db.startsWith(":") ? [db, ...files] : files;
  }
  return [];
}

/** `perl -pi -e …` and `ruby -i -pe …`: `-i`, alone, in a cluster or with a backup suffix. */
const IN_PLACE = /^-[abcdflnpstuvwxACDFSTUWX0-9]*i/;

/** The files an in-place `perl` or `ruby` edits: its operands, after the script when no `-e` gives it. */
function editedInPlace(args: string[]): string[] {
  const out: string[] = [];
  let scripted = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    if (IN_PLACE.test(arg)) continue;
    if (/^-[a-zA-Z0-9]*[eE]$/.test(arg)) {
      scripted = true;
      i += 1;
    } else if (/^-[a-zA-Z0-9]*?[eE]./.test(arg) && !/^-[mMI]/.test(arg)) {
      // The script written onto its option: `-es/a/b/`.
      scripted = true;
    } else if (!arg.startsWith("-")) out.push(arg);
  }
  return scripted ? out : out.slice(1);
}

/** Options of `git clone` and `git worktree add` that take the next word. */
const CLONE_VALUED = ["-b", "--branch", "-o", "--origin", "--depth", "-c", "--config", "-j"];
const CLONE_MORE = [
  ...["--reference", "--separate-git-dir", "--template", "-u", "--upload-pack", "--filter"],
  ...["--reference-if-able", "--jobs", "--shallow-since", "--shallow-exclude", "--bundle-uri"],
  ...["--server-option", "--ref-format", "--revision"],
];
const WORKTREE_VALUED = ["-b", "-B", "--reason", "--orphan"];
const SUBMODULE_VALUED = ["-b", "--branch", "--name", "--reference", "--depth"];

/** The files and folders a git command writes outside its repository's own state. */
export function gitWrites(args: string[]): string[] {
  const { sub, rest } = gitCommand(args);
  if (sub === "clone") {
    const names = operands(rest, [...CLONE_VALUED, ...CLONE_MORE]);
    return [...names.slice(1, 2), ...optionValues(rest, "--separate-git-dir")];
  }
  if (sub === "init") return operands(rest, ["-b", "--initial-branch", "--template"]).slice(0, 1);
  if (sub === "worktree" && rest[0]?.toLowerCase() === "add") {
    return operands(rest.slice(1), WORKTREE_VALUED).slice(0, 1);
  }
  if (sub === "worktree" && /^(?:remove|move)$/i.test(rest[0] ?? ""))
    return operands(rest.slice(1));
  if (sub === "format-patch") return optionValues(rest, "--output-directory", "-o");
  if (sub === "archive" || sub === "bundle") {
    const out = optionValues(rest, "--output", sub === "archive" ? "-o" : undefined);
    return sub === "bundle" && rest[0] === "create" ? [...out, ...rest.slice(1, 2)] : out;
  }
  // `git config --file x name value` changes that file; reading it writes nothing.
  if (sub === "config") {
    const changes = writesConfig(rest.map((a) => a.toLowerCase()));
    return changes ? optionValues(rest, "--file", "-f") : [];
  }
  if (sub === "submodule" && rest[0]?.toLowerCase() === "add") {
    // `git submodule add <url> <path>`: without a path it lands in the current folder.
    return operands(rest.slice(1), SUBMODULE_VALUED).slice(1, 2);
  }
  if (sub === "checkout-index") return optionValues(rest, "--prefix");
  // `git diff`, `git log`, `git show` and their kin write their output to `--output=file`.
  return optionValues(rest, "--output");
}
