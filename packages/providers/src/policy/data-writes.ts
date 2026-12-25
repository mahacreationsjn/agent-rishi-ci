import { readSmallFile } from "../util/small-file";
import { gitCommand } from "./git-options";
import { isInTemp, type PathContext, resolveAgainst } from "./paths";

/**
 * Commands that write files their data names, not their arguments (§11.2): a patch writes the
 * files in its headers, an archive the files it holds. Patch files on disk are read for their
 * paths; a patch from standard input and an archive can't be read here, so what they write is
 * unknown.
 *
 * git commands that move the worktree to other commits (`checkout <ref>`, `merge`, `pull`) write
 * files that are already in the repository's history, and the start-of-session check warns about
 * agents' rules that came in that way, so they aren't judged here.
 */
export type DataWrites = { paths: string[] } | "unknown" | undefined;

/** Largest patch file read for its paths; a bigger one is unknown. */
const MAX_PATCH = 8 * 1024 * 1024;

/** Archive tools and the arguments that make them extract. */
function extracts(bin: string, args: readonly string[]): boolean {
  const first = args[0] ?? "";
  switch (bin) {
    case "tar":
    case "bsdtar":
    case "gtar":
      return (
        (!first.startsWith("-") && first.includes("x")) ||
        args.some((a) => /^-[a-wyzA-Z]*x/.test(a) || a === "--extract" || a === "--get")
      );
    case "unzip":
    case "expand-archive":
    case "jar":
      return bin !== "jar" || /x/.test(first);
    case "7z":
    case "7za":
    case "7zz":
    case "unrar":
      return first === "x" || first === "e";
    case "cpio":
      return args.some((a) => /^-[a-zA-Z]*i/.test(a) || a === "--extract");
    default:
      return false;
  }
}

/** A name as git writes it when it holds unusual characters: `"b/cli\\056json"`. */
function unquotedName(name: string): string {
  const quoted = /^"(.*)"$/s.exec(name)?.[1];
  if (quoted === undefined) return name;
  return quoted.replace(/\\([0-7]{1,3}|.)/g, (_, c: string) =>
    /^[0-7]/.test(c) ? String.fromCharCode(Number.parseInt(c, 8)) : c,
  );
}

/** The file paths a unified or git patch writes, each with its leading folders also stripped. */
export function patchPaths(text: string): string[] {
  const found = new Set<string>();
  const add = (raw: string | undefined) => {
    const path = unquotedName(raw?.replace(/\t.*$/, "").trim() ?? "");
    if (!path || path === "/dev/null") return;
    const parts = path.split(/[\\/]+/);
    // `-p<n>` strips any number of leading folders, so each shorter path is a target too.
    for (let i = 0; i < parts.length; i += 1) found.add(parts.slice(i).join("/"));
  };
  for (const line of text.split(/\r?\n/)) {
    const git = /^diff --git ("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|\S+)$/.exec(line);
    if (git) {
      add(git[1]);
      add(git[2]);
      continue;
    }
    add(/^(?:\+\+\+|---|\*\*\*) (.+)$/.exec(line)?.[1]);
    add(/^(?:rename|copy) (?:to|from) (.+)$/.exec(line)?.[1]);
  }
  return [...found];
}

function readPatch(file: string, ctx: PathContext): string[] | undefined {
  try {
    const path = resolveAgainst(file, ctx);
    const text = readSmallFile(path, MAX_PATCH);
    return typeof text === "string" ? patchPaths(text) : undefined;
  } catch {
    return undefined;
  }
}

/** The patch files named: `git apply x.diff`, `patch -i x.diff`, `patch orig x.diff`. */
function patchFiles(bin: string, args: readonly string[]): string[] | undefined {
  const positional = args.filter((a) => !a.startsWith("-"));
  if (bin === "git") return gitCommand(args).rest.filter((a) => !a.startsWith("-"));
  const input = args.findIndex((a) => a === "-i" || a.startsWith("--input"));
  if (input >= 0) {
    const value = args[input]?.includes("=") ? args[input]?.split("=")[1] : args[input + 1];
    return value ? [value] : [];
  }
  return positional.slice(1, 2);
}

/** The folders an extraction writes into; none for the current one. */
function destinations(bin: string, args: readonly string[]): string[] {
  const after = (flags: string[]) =>
    args.flatMap((a, i) => (flags.includes(a.toLowerCase()) ? (args[i + 1] ?? []) : []));
  const joined = (prefix: RegExp) =>
    args.filter((a) => prefix.test(a)).map((a) => a.replace(prefix, ""));
  if (bin === "unzip") return after(["-d"]);
  if (bin === "expand-archive") {
    const named = after(["-destinationpath"]);
    return named.length > 0 ? named : args.filter((a) => !a.startsWith("-")).slice(1, 2);
  }
  if (bin.startsWith("7z")) return joined(/^-o/);
  return [...after(["-c", "--directory"]), ...joined(/^--directory=/), ...joined(/^-C(?=.)/)];
}

/** What `bin args` writes from its data, if it is a patch or an extraction. */
export function dataWrites(bin: string, args: readonly string[], ctx?: PathContext): DataWrites {
  if (extracts(bin, args)) {
    // No agent reads its rules from a temp folder. `tar -P` also writes outside the folder given.
    const folders = destinations(bin, args);
    const anywhere = args.some((a) => /^-[a-zA-Z]*P|^--absolute-n/.test(a));
    const temp = ctx && folders.length > 0 && folders.every((dest) => isInTemp(dest, ctx));
    return temp && !anywhere ? undefined : "unknown";
  }
  const sub = bin === "git" ? gitCommand(args).sub : undefined;
  if (bin !== "patch" && !(bin === "git" && (sub === "apply" || sub === "am"))) return undefined;
  // What ran before it on the line may have written another patch in its place.
  if (ctx?.changed) return "unknown";
  const files = patchFiles(bin, args);
  if (!files || files.length === 0 || !ctx) return "unknown";
  const paths: string[] = [];
  for (const file of files) {
    const found = readPatch(file, ctx);
    if (!found) return "unknown";
    paths.push(...found);
  }
  // `git apply --directory=dir` puts every file below `dir`.
  const below = args.flatMap((a, i) =>
    a === "--directory" ? (args[i + 1] ?? []) : (/^--directory=(.+)$/s.exec(a)?.[1] ?? []),
  );
  if (bin === "git") paths.push(...below.flatMap((dir) => paths.map((p) => `${dir}/${p}`)));
  return { paths };
}
