import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  BUILT_IN_PROFILE,
  type ModelProfile,
  ModelProfile as ModelProfileSchema,
  type ProfileFile,
  type ProfileInfo,
  ProfileName,
  type SaveProfileRequest,
} from "@agent-rishi/contracts";
import { Document, parseDocument, parse as parseYaml } from "yaml";
import { badRequest, conflict, notFound } from "../errors";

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

  constructor(
    private readonly dir: string,
    private readonly trustedUid?: number,
  ) {}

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
    const text = readProfileText(this.dir, name, this.trustedUid);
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

  /** Whether `<name>.yaml` is in the folder (valid or not). */
  has(name: string): boolean {
    return (
      ProfileName.safeParse(name).success && statOrNull(join(this.dir, `${name}.yaml`)) !== null
    );
  }

  /** One profile file for editing (F7c): its profile if it is valid, else why not, and its text. */
  file(name: string): ProfileFile {
    assertProfileName(name);
    const text = readProfileText(this.dir, name, this.trustedUid);
    if (typeof text !== "string") {
      throw text.error.includes("isn't in the profiles folder")
        ? notFound(text.error, "profile_not_found")
        : badRequest(text.error, "profile_unreadable");
    }
    const read = this.read(name);
    return {
      name,
      profile: "profile" in read ? read.profile : null,
      error: "error" in read ? read.error : null,
      text,
      digest: digestOf(text),
    };
  }

  /**
   * Save a profile to `<name>.yaml` (F7c): a new file (`create`), refused if one has the name, or
   * the file as it was read (`digest`), refused if it changed since, so no other edit is lost.
   * An existing file keeps its comments outside the rules. Written to a new file and renamed into
   * place, so a reader never sees half of it.
   */
  save(name: string, req: SaveProfileRequest): ProfileFile {
    assertProfileName(name);
    assertRealFolder(this.dir);
    const target = join(this.dir, `${name}.yaml`);
    const exists = statOrNull(target);
    if (exists?.isSymbolicLink()) {
      throw badRequest(`${name}.yaml is a link; only plain files are written`, "profile_link");
    }
    let before: string | null = null;
    const unchanged = () => {
      const text = readProfileText(this.dir, name);
      if (typeof text !== "string") throw badRequest(text.error, "profile_unreadable");
      if (!req.digest || req.digest !== digestOf(text)) {
        throw conflict(
          `${name}.yaml changed since it was opened. Open it again to see the change.`,
          "profile_changed",
        );
      }
      return text;
    };
    if (req.create) {
      if (exists) throw conflict(`A profile named ${name} already exists`, "profile_exists");
    } else {
      if (!exists) throw notFound(`${name}.yaml isn't in the profiles folder`, "profile_not_found");
      before = unchanged();
      // What the editor couldn't read, it doesn't replace: such a file is fixed by hand.
      const read = parseProfile(before, `${name}.yaml`);
      if ("error" in read) {
        throw conflict(
          `${read.error}. Fix it by hand; it isn't changed here.`,
          "profile_unreadable",
        );
      }
    }
    const text = profileYaml(ModelProfileSchema.parse(req.profile), before);
    if (Buffer.byteLength(text) > MAX_PROFILE_BYTES) {
      throw badRequest("The profile would be larger than 256 KB", "profile_too_large");
    }
    const temp = join(this.dir, `.${name}.${randomBytes(6).toString("hex")}.tmp`);
    // A changed file keeps who may read it; a new one is readable as profiles are, not secret.
    const mode = exists ? exists.mode & 0o777 : 0o644;
    try {
      writeFileSync(temp, text, { flag: "wx", mode });
      chmodSync(temp, mode);
      if (req.create) {
        // A link to the new name fails if a file got the name meanwhile: never replaced.
        linkSync(temp, target);
        rmSync(temp, { force: true });
      } else {
        // As close to the swap as can be: a hand edit since the read isn't overwritten.
        unchanged();
        renameSync(temp, target);
      }
    } catch (error) {
      rmSync(temp, { force: true });
      if ((error as { code?: string }).code === "EEXIST") {
        throw conflict(`A profile named ${name} already exists`, "profile_exists");
      }
      throw error;
    }
    return this.file(name);
  }

  /** Delete `<name>.yaml` (F7c). A link is removed itself, never what it points to. */
  remove(name: string): void {
    assertProfileName(name);
    assertRealFolder(this.dir);
    const target = join(this.dir, `${name}.yaml`);
    if (!statOrNull(target))
      throw notFound(`${name}.yaml isn't in the profiles folder`, "profile_not_found");
    unlinkSync(target);
  }
}

const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");

function assertProfileName(name: string): void {
  if (!ProfileName.safeParse(name).success) {
    throw badRequest(
      `"${name}" isn't a profile file name: use lowercase letters, digits, "-" and "_"`,
      "profile_name",
    );
  }
}

function assertRealFolder(dir: string): void {
  const folder = statOrNull(dir);
  if (!folder || folder.isSymbolicLink() || !folder.isDirectory()) {
    throw badRequest(
      "The profiles folder is missing, a link or not a folder; only a real folder is written",
      "profile_folder",
    );
  }
}

function statOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/**
 * A profile as YAML. Given the file's old text, its document is changed in place, so comments
 * outside the rules (a heading, notes beside `name`) stay; otherwise a new file with a heading.
 */
export function profileYaml(profile: ModelProfile, before: string | null): string {
  const old = before === null ? null : parseDocument(before, { uniqueKeys: true });
  const doc = old && old.errors.length === 0 ? old : new Document({});
  if (!old || old.errors.length > 0) {
    doc.commentBefore =
      " An Agent Rishi model profile (docs/foundation.md §5).\n" +
      ' allow: the models each capability may use ("*": every capability).\n' +
      " tags: capabilities given to models, besides probing and your own.";
  }
  /** Set a top-level value, keeping the comments that were on the value it replaces. */
  const put = (key: string, value: unknown) => {
    const old = doc.get(key, true) as { comment?: string | null; commentBefore?: string | null };
    const node = doc.createNode(value) as typeof old;
    if (old && typeof old === "object") {
      if (old.comment) node.comment = old.comment;
      if (old.commentBefore) node.commentBefore = old.commentBefore;
    }
    doc.set(key, node);
  };
  put("version", 1);
  put("name", profile.name);
  if (profile.description) put("description", profile.description);
  else doc.delete("description");
  put("allow", profile.allow);
  put("tags", profile.tags);
  return String(doc);
}

/**
 * A profile file's text, read safely: the folder must be a real folder (not a link), the file
 * is opened without following a link (where the system can), checked through the opened handle
 * to be a plain file, and read from that handle up to the size limit, so a file swapped or grown
 * after a check can't be read in its place.
 */
function readProfileText(
  dir: string,
  name: string,
  trustedUid?: number,
): string | { error: string } {
  const file = `${name}.yaml`;
  try {
    const folder = lstatSync(dir);
    if (folder.isSymbolicLink() || !folder.isDirectory()) {
      return { error: "The profiles folder is a link or not a folder; only a real folder is read" };
    }
    if (trustedUid !== undefined && (folder.uid !== trustedUid || (folder.mode & 0o022) !== 0)) {
      return { error: "The managed profiles folder must be writable only by the OS administrator" };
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
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { error: `${file} isn't a file` };
    if (trustedUid !== undefined && (stat.uid !== trustedUid || (stat.mode & 0o022) !== 0)) {
      return { error: `${file} must be writable only by the OS administrator` };
    }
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

/** Evaluating a profile is shared with the web (`@agent-rishi/contracts`, `model-policy.ts`). */
export {
  allowedFor,
  allowsEveryModel,
  modelMatches,
  profileAllows,
  type SourceFacts,
  sourceMatches,
  taggedWith,
} from "@agent-rishi/contracts";
