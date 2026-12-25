import type { DiffFile, DiffFileStat } from "@agent-rishi/contracts";

const CHANGE: Record<DiffFileStat["status"], DiffFile["change"]> = {
  added: "add",
  modified: "modify",
  deleted: "delete",
  renamed: "rename",
  copied: "add",
  type_changed: "modify",
};

/** Shown for a file whose changes couldn't be told apart from another's. */
const UNAVAILABLE =
  "@@ -0,0 +0,0 @@ This file's changes can't be shown here. Look at them with git.\n";

/** Split a unified `git diff` into per-file patches keyed by the new (or deleted) path. */
export function splitPatch(diff: string): Map<string, string> {
  const out = new Map<string, string>();
  // Only a line feed ends a line of a diff: a file may hold other line ends.
  const chunks = diff.split(/(?<=^|\n)(?=diff --git )/).filter((c) => c.startsWith("diff --git "));
  const twice = new Set<string>();
  for (const chunk of chunks) {
    const path = patchPath(chunk);
    if (path === undefined) continue;
    if (out.has(path)) twice.add(path);
    out.set(path, chunk);
  }
  // git names a file once: with two, neither can be taken for the file's.
  for (const path of twice) out.delete(path);
  return out;
}

/** Path a file patch belongs to: `+++ b/<path>`, or `--- a/<path>` for deletions. */
function patchPath(chunk: string): string | undefined {
  // The lines before the first hunk: what follows is the file's own text.
  const lines = chunk.split("\n");
  const hunk = lines.findIndex((line) => line.startsWith("@@ "));
  const head = hunk === -1 ? lines : lines.slice(0, hunk);
  for (const [mark, side] of [
    ["+++ ", "b/"],
    ["--- ", "a/"],
    ["rename to ", ""],
    ["copy to ", ""],
  ] as const) {
    const line = head.find((l) => l.startsWith(mark));
    const name = line && unquote(line.slice(mark.length));
    if (name && name !== "/dev/null" && name.startsWith(side)) return name.slice(side.length);
  }
  // A binary file has none of them, and the same name on both sides.
  const both = (head[0] ?? "").slice("diff --git ".length);
  if (both.startsWith('"')) return unquote(both.slice(both.length / 2 + 1)).slice(2);
  return both.slice((both.length + 1) / 2).slice(2) || undefined;
}

/** A name as git writes it: quoted, with escapes, when it holds unusual characters. */
function unquote(name: string): string {
  if (!name.startsWith('"')) return name.replace(/\t$/, "");
  const inner = name.slice(1, name.lastIndexOf('"'));
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const octal = /^\\([0-3][0-7]{2})/.exec(inner.slice(i, i + 4))?.[1];
    if (octal) {
      bytes.push(Number.parseInt(octal, 8));
      i += 3;
    } else if (inner[i] === "\\") {
      const escaped = inner[++i] ?? "";
      const known: Record<string, string> = {
        n: "\n",
        t: "\t",
        r: "\r",
        a: "\x07",
        b: "\b",
        f: "\f",
        v: "\v",
      };
      bytes.push(...Buffer.from(known[escaped] ?? escaped));
    } else bytes.push(...Buffer.from(inner[i] ?? ""));
  }
  return Buffer.from(bytes).toString("utf8");
}

/** Combine runner stats and the unified diff into the UI's per-file shape. */
export function toDiffFiles(diff: string, stats: DiffFileStat[]): DiffFile[] {
  const patches = splitPatch(diff);
  return stats.map((stat) => {
    const patch = patches.get(stat.path);
    const changed = stat.additions + stat.deletions > 0;
    return {
      path: stat.path,
      ...(stat.oldPath ? { previousPath: stat.oldPath } : {}),
      change: CHANGE[stat.status],
      additions: stat.additions,
      deletions: stat.deletions,
      ...(stat.binary ? { binary: true } : {}),
      patch: patch ?? (changed && !stat.binary ? UNAVAILABLE : ""),
    };
  });
}

/** Per-file stats from a unified diff, for runner results that carry no stats. */
export function statsFromPatch(diff: string): DiffFileStat[] {
  const stats: DiffFileStat[] = [];
  for (const [path, chunk] of splitPatch(diff)) {
    let additions = 0;
    let deletions = 0;
    for (const line of chunk.split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++")) additions++;
      else if (line.startsWith("-") && !line.startsWith("---")) deletions++;
    }
    const status: DiffFileStat["status"] = /^new file mode/m.test(chunk)
      ? "added"
      : /^deleted file mode/m.test(chunk)
        ? "deleted"
        : /^rename from/m.test(chunk)
          ? "renamed"
          : "modified";
    const oldPath = /^rename from (.+)$/m.exec(chunk)?.[1];
    stats.push({
      path,
      ...(oldPath ? { oldPath } : {}),
      status,
      additions,
      deletions,
      binary: /^Binary files /m.test(chunk),
    });
  }
  return stats;
}
