import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { join } from "node:path";
import {
  type ApiProvider,
  BUILT_IN_PROFILE,
  type Capability,
  type ModelProfile,
  ModelProfile as ModelProfileSchema,
  type ProfileInfo,
  ProfileName,
  type ProfileRule,
} from "@agent-rishi/contracts";
import { parse as parseYaml } from "yaml";

/**
 * Model profiles (`docs/foundation.md` §5): YAML files in `<home>/profiles`, read and checked
 * here, and the rules that say which models a profile allows and tags.
 *
 * A profile is read on every use, by its content: a changed file counts at once, whatever its
 * timestamps. Only plain files directly in the folder are read, named by `ProfileName`, so a
 * name from settings can't reach outside it, and a link is refused rather than followed. A
 * chosen file that is missing, too large, not YAML or not a valid profile fails closed: it
 * allows nothing, and says why.
 */

/** The largest profile file read. */
export const MAX_PROFILE_BYTES = 256 * 1024;

/** A profile that can be applied: the file's own, the built-in one, or one that allows nothing. */
export interface LoadedProfile {
  info: ProfileInfo;
  profile: ModelProfile;
}

/** Allows nothing: what a chosen profile that can't be read stands for. */
const NOTHING: ModelProfile = {
  version: 1,
  name: "Nothing (the profile has an error)",
  allow: {},
  tags: {},
};

const BUILT_IN_INFO: ProfileInfo = {
  name: null,
  label: BUILT_IN_PROFILE.name,
  description: BUILT_IN_PROFILE.description ?? null,
  error: null,
};

export class ProfileStore {
  /** Parsed profiles by their content's digest. */
  private readonly parsed = new Map<string, { profile: ModelProfile } | { error: string }>();

  constructor(private readonly dir: string) {}

  /** Where profile files live. */
  get folder(): string {
    return this.dir;
  }

  builtIn(): LoadedProfile {
    return { info: BUILT_IN_INFO, profile: BUILT_IN_PROFILE };
  }

  /**
   * The profile `name` (from `settings.models.profile`) stands for: the built-in one for null,
   * else its file's, or one that allows nothing, with the reason, when it can't be used.
   */
  active(name: string | null): LoadedProfile {
    if (name === null) return this.builtIn();
    const read = this.read(name);
    if ("error" in read) {
      return {
        info: {
          name: ProfileName.safeParse(name).success ? name : null,
          label: name,
          description: null,
          error: read.error,
        },
        profile: NOTHING,
      };
    }
    return {
      info: {
        name,
        label: read.profile.name,
        description: read.profile.description ?? null,
        error: null,
      },
      profile: read.profile,
    };
  }

  /** Every profile file in the folder, each with its error if it has one. */
  list(): ProfileInfo[] {
    let entries: string[];
    try {
      entries = readdirSync(this.dir);
    } catch {
      return [];
    }
    return entries
      .filter((f) => f.endsWith(".yaml"))
      .map((f) => f.slice(0, -".yaml".length))
      .filter((name) => ProfileName.safeParse(name).success)
      .sort()
      .map((name) => this.active(name).info);
  }

  private read(name: string): { profile: ModelProfile } | { error: string } {
    if (!ProfileName.safeParse(name).success) {
      return {
        error: `"${name}" isn't a profile file name: use lowercase letters, digits, "-" and "_"`,
      };
    }
    const text = readProfileText(this.dir, name);
    if (typeof text !== "string") return text;
    // Keyed by name too: an error names its file, and two files may hold the same text.
    const key = `${name}\n${createHash("sha256").update(text).digest("hex")}`;
    let cached = this.parsed.get(key);
    if (!cached) {
      cached = parseProfile(text, `${name}.yaml`);
      if (this.parsed.size > 100) this.parsed.clear();
      this.parsed.set(key, cached);
    }
    return cached;
  }
}

/**
 * A profile file's text, read safely: the folder must be a real folder (not a link), the file
 * is opened without following a link (where the system can), checked through the opened handle
 * to be a plain file, and read from that handle up to the size limit, so a file swapped or grown
 * after a check can't be read in its place.
 */
function readProfileText(dir: string, name: string): string | { error: string } {
  const file = `${name}.yaml`;
  try {
    const folder = lstatSync(dir);
    if (folder.isSymbolicLink() || !folder.isDirectory()) {
      return { error: "The profiles folder is a link or not a folder; only a real folder is read" };
    }
  } catch {
    return { error: `${file} isn't in the profiles folder` };
  }
  let fd: number;
  try {
    // O_NOFOLLOW where the system has it (not on Windows), checked by lstat as well.
    if (lstatSync(join(dir, file)).isSymbolicLink()) {
      return { error: `${file} is a link; only plain files are read` };
    }
    fd = openSync(join(dir, file), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT") return { error: `${file} isn't in the profiles folder` };
    if (code === "ELOOP") return { error: `${file} is a link; only plain files are read` };
    return { error: `${file} can't be read` };
  }
  try {
    if (!fstatSync(fd).isFile()) return { error: `${file} isn't a file` };
    const buffer = Buffer.alloc(MAX_PROFILE_BYTES + 1);
    let size = 0;
    for (;;) {
      const n = readSync(fd, buffer, size, buffer.length - size, null);
      if (n === 0) break;
      size += n;
      if (size > MAX_PROFILE_BYTES) return { error: `${file} is larger than 256 KB` };
    }
    return buffer.subarray(0, size).toString("utf8");
  } catch {
    return { error: `${file} can't be read` };
  } finally {
    closeSync(fd);
  }
}

/** A profile from YAML text, or why it isn't one. */
export function parseProfile(
  text: string,
  file: string,
): { profile: ModelProfile } | { error: string } {
  let data: unknown;
  try {
    data = parseYaml(text, { maxAliasCount: 50, uniqueKeys: true, prettyErrors: false });
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : "it isn't valid YAML";
    return { error: `${file} isn't valid YAML: ${reason}` };
  }
  const parsed = ModelProfileSchema.safeParse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
    return { error: `${file} isn't a valid profile${where}: ${issue?.message ?? "invalid"}` };
  }
  return { profile: parsed.data };
}

/** What a rule's source is matched against. */
export interface SourceFacts {
  kind: "sign-in" | "connection";
  /** The CLI's id for a sign-in; the connection's id for a connection. */
  id: string;
  /** A connection's provider. */
  provider?: ApiProvider;
  /** A connection's name, when no other connection has it (see `uniqueNames`). */
  uniqueName?: string;
}

/** Whether a rule's `source` covers a model's source. */
export function sourceMatches(pattern: string, source: SourceFacts): boolean {
  if (pattern === "*") return true;
  if (pattern === "sign-in") return source.kind === "sign-in";
  if (pattern.startsWith("sign-in:")) {
    return source.kind === "sign-in" && pattern.slice("sign-in:".length) === source.id;
  }
  if (pattern.startsWith("connection:")) {
    const name = pattern.slice("connection:".length);
    return source.kind === "connection" && source.uniqueName === name;
  }
  return source.kind === "connection" && source.provider === pattern;
}

/**
 * Whether a model id matches a pattern: `*` is any run of characters, `?` any one, everything
 * else itself; case is ignored. No regular expression: the classic two-pointer wildcard match,
 * which goes back only to the last `*`, so its work stays within pattern length × id length
 * whatever the pattern.
 */
export function modelMatches(pattern: string, model: string): boolean {
  const p = [...pattern.toLowerCase()];
  const s = [...model.toLowerCase()];
  let i = 0;
  let j = 0;
  let star = -1;
  let mark = 0;
  while (j < s.length) {
    if (i < p.length && (p[i] === "?" || (p[i] !== "*" && p[i] === s[j]))) {
      i++;
      j++;
    } else if (i < p.length && p[i] === "*") {
      star = i++;
      mark = j;
    } else if (star >= 0) {
      i = star + 1;
      j = ++mark;
    } else {
      return false;
    }
  }
  while (i < p.length && p[i] === "*") i++;
  return i === p.length;
}

function ruleMatches(rule: ProfileRule, source: SourceFacts, model: string): boolean {
  return sourceMatches(rule.source, source) && rule.models.some((p) => modelMatches(p, model));
}

/** The capabilities a profile allows a model for. */
export function allowedFor(
  profile: ModelProfile,
  source: SourceFacts,
  model: string,
  capabilities: readonly Capability[],
): Capability[] {
  const all = (profile.allow["*"] ?? []).some((r) => ruleMatches(r, source, model));
  return capabilities.filter(
    (c) => all || (profile.allow[c] ?? []).some((r) => ruleMatches(r, source, model)),
  );
}

/** The capabilities a profile's `tags` give a model. */
export function taggedWith(
  profile: ModelProfile,
  source: SourceFacts,
  model: string,
  capabilities: readonly Capability[],
): Capability[] {
  return capabilities.filter((c) =>
    (profile.tags[c] ?? []).some((r) => ruleMatches(r, source, model)),
  );
}
