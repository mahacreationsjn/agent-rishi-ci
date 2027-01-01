import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { DamagedUserItemKind, RepoRefDamageReason } from "@agent-rishi/contracts";
import { git } from "./exec";
import { fetchErrorText } from "./fetch-error";

export const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export interface RefEntry {
  ref: string;
  file: string;
  oid: string | null;
  reason?: RepoRefDamageReason;
  detail?: string;
  packed?: boolean;
}

/** Collect loose ref files under `<commonDir>/<subpath>`, relative to `<commonDir>`. */
export function walkLooseRefs(commonDir: string, subpath: string, out: RefEntry[]): void {
  const root = join(commonDir, subpath);
  if (!existsSync(root)) return;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const full = join(dir, name);
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        stack.push(full);
        continue;
      }
      // Git creates transient *.lock files beside refs during updates; they are not refs.
      if (name.endsWith(".lock")) continue;
      const ref = relative(commonDir, full).replaceAll("\\", "/");
      if (st.size === 0) {
        out.push({ ref, file: full, oid: null, reason: "empty", detail: "ref file is 0 bytes" });
        continue;
      }
      let raw: string;
      try {
        raw = readFileSync(full, "utf8").trim();
      } catch (err) {
        out.push({
          ref,
          file: full,
          oid: null,
          reason: "bad_content",
          detail: `could not read ref file: ${fetchErrorText(err)}`,
        });
        continue;
      }
      if (raw.startsWith("ref:")) {
        out.push({ ref, file: full, oid: null });
        continue;
      }
      if (!OID_RE.test(raw)) {
        out.push({
          ref,
          file: full,
          oid: null,
          reason: "bad_content",
          detail: `invalid object id content (${raw.slice(0, 64)})`,
        });
        continue;
      }
      out.push({ ref, file: full, oid: raw });
    }
  }
}

/** Read `packed-refs` without modifying it; returns parsed ref entries. */
export function readPackedRefs(commonDir: string): RefEntry[] {
  const file = join(commonDir, "packed-refs");
  if (!existsSync(file)) return [];
  const entries: RefEntry[] = [];
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return entries;
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith("#") || line.startsWith("^")) continue;
    const space = line.indexOf(" ");
    if (space < 0) continue;
    const oid = line.slice(0, space).trim();
    const ref = line.slice(space + 1).trim();
    if (!ref) continue;
    if (!OID_RE.test(oid)) {
      entries.push({
        ref,
        file,
        oid: null,
        packed: true,
        reason: "bad_content",
        detail: `invalid packed-refs entry for ${ref}`,
      });
    } else {
      entries.push({ ref, file, oid, packed: true });
    }
  }
  return entries;
}

/** Check which OIDs exist in the object database via one `git cat-file --batch-check` call. */
export async function missingObjects(
  repoPath: string,
  oids: string[],
): Promise<Map<string, string>> {
  const missing = new Map<string, string>();
  const unique = [...new Set(oids)];
  if (unique.length === 0) return missing;
  const out = await git(repoPath, ["cat-file", "--batch-check"], {
    input: `${unique.join("\n")}\n`,
    okCodes: [0],
    timeoutMs: 60_000,
  }).catch(() => null);
  if (!out) return missing;
  const lines = out.stdout.toString("utf8").split(/\r?\n/);
  for (let i = 0; i < unique.length; i++) {
    const oid = unique[i] as string;
    const line = (lines[i] ?? "").trim();
    if (!line || line.endsWith(" missing")) {
      missing.set(oid, `object ${oid.slice(0, 12)} is missing from the repository`);
    }
  }
  return missing;
}

/** Classify a user ref name for reporting and pick a read-only command that shows more. */
export function userItemKind(ref: string): DamagedUserItemKind {
  if (ref.startsWith("refs/heads/")) return "branch";
  if (ref.startsWith("refs/tags/")) return "tag";
  if (ref.startsWith("refs/remotes/")) return "remote_ref";
  return "packed_ref";
}

export function inspectCommandFor(kind: DamagedUserItemKind, name: string): string {
  switch (kind) {
    case "index":
      return "git status && git ls-files --stage";
    case "head":
      return "git symbolic-ref HEAD; git fsck --full";
    case "object":
      return `git cat-file -p ${name} || git fsck --full`;
    case "branch":
    case "tag":
    case "remote_ref":
      return `git show-ref --verify ${name}; git fsck --full`;
    default:
      return "git fsck --full";
  }
}
