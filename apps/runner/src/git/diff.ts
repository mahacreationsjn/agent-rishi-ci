import type { DiffFileStat } from "@agent-rishi/contracts";
import { git, splitNul } from "./exec";
import { STAY_OUT } from "./nested";

const STATUS: Record<string, DiffFileStat["status"]> = {
  A: "added",
  M: "modified",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "type_changed",
};

interface NameStatus {
  status: DiffFileStat["status"];
  path: string;
  oldPath?: string;
}

/** Parse `git diff --name-status -z` output. */
export function parseNameStatus(out: Buffer | string): NameStatus[] {
  const fields = splitNul(out);
  const result: NameStatus[] = [];
  for (let i = 0; i < fields.length; ) {
    const code = fields[i++] ?? "";
    const status = STATUS[code[0] ?? ""] ?? "modified";
    if (status === "renamed" || status === "copied") {
      const oldPath = fields[i++] ?? "";
      const path = fields[i++] ?? "";
      result.push({ status, path, oldPath });
    } else {
      result.push({ status, path: fields[i++] ?? "" });
    }
  }
  return result;
}

interface NumStat {
  path: string;
  additions: number;
  deletions: number;
  binary: boolean;
}

/** Parse `git diff --numstat -z` output (renames use `\0old\0new` after an empty path). */
export function parseNumStat(out: Buffer | string): NumStat[] {
  const fields = splitNul(out);
  const result: NumStat[] = [];
  for (let i = 0; i < fields.length; ) {
    const head = fields[i++] ?? "";
    const [add = "0", del = "0", inlinePath = ""] = head.split("\t");
    let path = inlinePath;
    if (path === "") {
      i++; // old path
      path = fields[i++] ?? "";
    }
    const binary = add === "-" && del === "-";
    result.push({
      path,
      additions: binary ? 0 : Number(add),
      deletions: binary ? 0 : Number(del),
      binary,
    });
  }
  return result;
}

/** No program or display setting of the repository has a say in a diff the owner reviews. */
export const PLAIN = ["--no-ext-diff", "--no-textconv", STAY_OUT];
const DIFF_FLAGS = [
  ...PLAIN,
  "--no-color",
  "-M",
  "--full-index",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

/** Changed lines of each file in `patch`, whose files are `paths` in that order. */
function countLines(patch: string, paths: string[]): NumStat[] {
  // A line of a file's content never starts a line of the patch by itself.
  return patch
    .split(/^diff --git /m)
    .slice(1)
    .flatMap((file, i) => {
      const lines = file.slice(file.search(/^@@ /m)).split("\n");
      const count = (sign: string) => lines.filter((line) => line.startsWith(sign)).length;
      const path = paths[i];
      const none = !/^@@ /m.test(file);
      if (path === undefined) return [];
      return [
        { path, additions: none ? 0 : count("+"), deletions: none ? 0 : count("-"), binary: false },
      ];
    });
}

/** As git: a file with a NUL among its first bytes is binary. */
const LOOKED_AT = 8000;
/** Bigger files, and more of them, stay as git shows them. */
const MOST_BYTES = 2 * 1024 * 1024;
const MOST_FILES = 200;

/** The blobs `ids` that are text, of those not too big to look at. */
async function textBlobs(cwd: string, ids: string[]): Promise<Set<string>> {
  const input = `${ids.join("\n")}\n`;
  const sizes = await git(cwd, ["cat-file", "--batch-check=%(objectname) %(objectsize)"], {
    input,
  });
  const small = sizes.stdout
    .toString("utf8")
    .split("\n")
    .flatMap((line) => {
      const [id = "", size] = line.split(" ");
      return id && Number(size) <= MOST_BYTES ? [id] : [];
    });
  const text = new Set<string>();
  // In parts, so what is held at once stays small.
  for (let i = 0; i < small.length; i += 20) {
    const part = small.slice(i, i + 20);
    const { stdout } = await git(cwd, ["cat-file", "--batch=%(objectname) %(objectsize)"], {
      input: `${part.join("\n")}\n`,
    });
    let at = 0;
    while (at < stdout.length) {
      const end = stdout.indexOf(10, at);
      if (end < 0) break;
      const [id = "", size = "0"] = stdout.subarray(at, end).toString("utf8").split(" ");
      const start = end + 1;
      const next = start + Number(size);
      if (!stdout.subarray(start, Math.min(next, start + LOOKED_AT)).includes(0)) text.add(id);
      at = next + 1;
    }
  }
  return text;
}

/**
 * Of `paths`, which git calls binary, those whose content is text on both sides: an attribute
 * says so (`-diff` in `.gitattributes`), which the agent can write, and would hide its changes.
 */
async function calledBinary(
  cwd: string,
  from: string,
  to: string,
  paths: string[],
): Promise<string[]> {
  if (paths.length === 0 || paths.length > MOST_FILES) return [];
  const raw = await git(
    cwd,
    ["diff", ...PLAIN, "--raw", "-z", "--no-abbrev", "--no-renames", from, to, "--", ...paths],
    { env: { GIT_LITERAL_PATHSPECS: "1" } },
  );
  const fields = splitNul(raw.stdout);
  const sides = new Map<string, string[]>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, , before = "", after = ""] = (fields[i] as string).split(" ");
    sides.set(
      fields[i + 1] as string,
      [before, after].filter((id) => /[^0]/.test(id)),
    );
  }
  const text = await textBlobs(cwd, [...new Set([...sides.values()].flat())]);
  // In git's order, which a patch of these files has too.
  return [...sides].flatMap(([path, ids]) =>
    ids.length > 0 && ids.every((id) => text.has(id)) ? [path] : [],
  );
}

/**
 * Unified diff and per-file stats between two tree-ish objects. Never reads or writes the
 * index or working tree.
 */
export async function diffTrees(
  cwd: string,
  from: string,
  to: string,
  paths: string[] = [],
): Promise<{ diff: string; files: DiffFileStat[] }> {
  const spec = paths.length > 0 ? ["--", ...paths] : [];
  const [names, nums] = await Promise.all([
    git(cwd, ["diff", ...PLAIN, "--name-status", "-z", "-M", from, to, ...spec]),
    git(cwd, ["diff", ...PLAIN, "--numstat", "-z", "-M", from, to, ...spec]),
  ]);
  const numbers = parseNumStat(nums.stdout);
  const binary = numbers.filter((s) => s.binary).map((s) => s.path);
  const shown = await calledBinary(cwd, from, to, binary);
  const others = [
    ...(paths.length > 0 ? ["--", ...paths] : shown.length > 0 ? ["--", ":/"] : []),
    ...shown.map((path) => `:(exclude,literal,top)${path}`),
  ];
  const long = { timeoutMs: 120_000 };
  const patches = [await git(cwd, ["diff", ...DIFF_FLAGS, from, to, ...others], long)];
  if (shown.length > 0) {
    const patch = await git(
      cwd,
      ["diff", ...DIFF_FLAGS, "--no-renames", "--text", from, to, "--", ...shown],
      { ...long, env: { GIT_LITERAL_PATHSPECS: "1" } },
    );
    patches.push(patch);
    numbers.push(...countLines(patch.stdout.toString("utf8"), shown));
  }
  const stats = new Map(numbers.map((s) => [s.path, s]));
  const files = parseNameStatus(names.stdout).map((entry): DiffFileStat => {
    const stat = stats.get(entry.path);
    return {
      path: entry.path,
      ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
      status: entry.status,
      additions: stat?.additions ?? 0,
      deletions: stat?.deletions ?? 0,
      binary: stat?.binary ?? false,
    };
  });
  return { diff: patches.map((patch) => patch.stdout.toString("utf8")).join(""), files };
}
