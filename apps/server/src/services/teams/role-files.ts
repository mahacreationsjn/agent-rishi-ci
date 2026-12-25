import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import {
  type RoleTemplateCatalogResponse,
  RoleTemplateFile,
  type RoleTemplateFileOrigin,
  TeamDefinitionFile,
} from "@agent-rishi/contracts";
import { parse as parseYaml } from "yaml";

/** Plenty for a role or a team; the YAML parser's time grows with the square of a file's keys. */
const MAX_ROLE_BYTES = 32 * 1024;
const MAX_FILES = 100;
type FileError = RoleTemplateCatalogResponse["errors"][number];
type Declaration<T> = { origin: RoleTemplateFileOrigin; template: T };

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** Read only regular YAML files directly inside the configured teams folder. */
export function readRoleFiles(root: string, folders: string[], origin: Origin) {
  return readDeclarations(root, folders, origin, parseRoleFile);
}
export function readTeamFiles(root: string, folders: string[], origin: Origin) {
  return readDeclarations(root, folders, origin, (data: unknown) => {
    if (kindOf(data) !== "team") return null;
    const parsed = TeamDefinitionFile.safeParse(data);
    if (parsed.success) return parsed.data;
    throw invalidDeclaration("team definition", parsed.error.issues[0]);
  });
}

type Origin = (file: string) => RoleTemplateFileOrigin;
function readDeclarations<T>(
  root: string,
  folders: string[],
  origin: Origin,
  parse: (data: unknown) => T | null,
) {
  const files: Declaration<T>[] = [];
  const errors: FileError[] = [];
  let dir = root;
  let names: string[];
  try {
    dir = realpathSync(root);
    for (const folder of folders) {
      dir = join(dir, folder);
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error("The teams folder must be a real directory");
      }
    }
    names = readdirSync(dir)
      .filter((name) => name.endsWith(".yaml"))
      .sort();
  } catch (error) {
    if (!missing(error)) {
      errors.push({
        origin: origin(folders.join("/")),
        message: "Cannot read the teams folder as a real directory",
      });
    }
    return { files, errors };
  }
  if (names.length > MAX_FILES) {
    errors.push({
      origin: origin(folders.join("/")),
      message: `Only the first ${MAX_FILES} of ${names.length} files are read`,
    });
  }
  for (const name of names.slice(0, MAX_FILES)) {
    const file = origin(name);
    try {
      const parsed = parse(parseDocument(readRoleText(join(dir, name))));
      if (parsed) files.push({ origin: file, template: parsed });
    } catch (error) {
      errors.push({
        origin: file,
        message: error instanceof Error ? error.message : "Cannot read role template",
      });
    }
  }
  return { files, errors };
}

function parseDocument(text: string): unknown {
  try {
    return parseYaml(text, { maxAliasCount: 0, uniqueKeys: true, prettyErrors: false });
  } catch {
    throw new Error("Invalid YAML. Use unique keys and write values without aliases.");
  }
}
function kindOf(data: unknown): unknown {
  return data && typeof data === "object" && "kind" in data ? data.kind : null;
}
function parseRoleFile(data: unknown): RoleTemplateFile | null {
  if (kindOf(data) === "team") return null;
  const parsed = RoleTemplateFile.safeParse(data);
  if (parsed.success) return parsed.data;
  throw invalidDeclaration("role template", parsed.error.issues[0]);
}
function invalidDeclaration(kind: string, issue?: { path: PropertyKey[]; message: string }): Error {
  const at = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
  return new Error(`Invalid ${kind}${at}: ${issue?.message ?? "invalid value"}`);
}

function readRoleText(path: string): string {
  let fd: number;
  try {
    if (!lstatSync(path).isFile()) throw new Error("not a plain file");
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    throw new Error("Cannot read this role template as a plain file");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("A role template must be a plain file");
    if (stat.size > MAX_ROLE_BYTES) throw new Error("A role template must be no larger than 32 KB");
    const buffer = Buffer.alloc(Math.min(stat.size + 1, MAX_ROLE_BYTES + 1));
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      if (count === 0) break;
      size += count;
    }
    if (size === buffer.length)
      throw new Error("The role template changed while it was being read");
    return buffer.subarray(0, size).toString("utf8");
  } finally {
    closeSync(fd);
  }
}
