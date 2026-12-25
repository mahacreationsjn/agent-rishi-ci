import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  type AutomationAction,
  type AutomationFileError,
  AutomationFileFrontmatter,
  AutomationGuards,
  type AutomationTemplate,
  AUTOMATION_IMPORT_LIMITS as LIMITS,
} from "@agent-rishi/contracts";
import { readRealFile, WorkspaceFsError } from "@agent-rishi/providers";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

/** An automation Markdown file, parsed and normalized. */
export interface ParsedAutomationFile {
  /** File name without `.md`, normalized to `[a-z0-9-]`. */
  id: string;
  frontmatter: AutomationFileFrontmatter;
  action: AutomationAction;
  guards: AutomationGuards;
  workKey: string;
  /**
   * Frontmatter keys the format does not know (`guards.maxPerDya`), dotted. Files in the
   * automation folders ignore them; imports refuse them, so a typo never goes unnoticed.
   */
  unknownFields: string[];
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Keys of `raw` that parsing dropped, at any depth, as dotted paths. */
export function unknownKeys(raw: unknown, parsed: unknown, prefix = ""): string[] {
  if (!isPlainObject(raw) || !isPlainObject(parsed)) return [];
  return Object.keys(raw).flatMap((key) =>
    key in parsed ? unknownKeys(raw[key], parsed[key], `${prefix}${key}.`) : [`${prefix}${key}`],
  );
}

const FRONTMATTER = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/;

/** `Security Audit.md` -> `security-audit`. */
export function fileStemToId(fileName: string): string {
  return (
    fileName
      .replace(/\.md$/i, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "automation"
  );
}

/**
 * Parse an automation file: YAML frontmatter (`AutomationFileFrontmatter`) and a Markdown body,
 * which is the prompt (`start_session`), the message (`message_pm`) or extra triage guidance.
 * Throws an `Error` with a readable message when the file is invalid.
 */
export function parseAutomationMarkdown(text: string, id: string): ParsedAutomationFile {
  const match = FRONTMATTER.exec(text);
  if (!match) throw new Error("Missing YAML frontmatter (the file must start with ---)");
  if ((match[1]?.length ?? 0) > MAX_FRONTMATTER_CHARS) {
    throw new Error(`The frontmatter is longer than ${MAX_FRONTMATTER_CHARS / 1024} KB`);
  }
  let raw: unknown;
  try {
    raw = parseYaml(match[1] ?? "");
  } catch (error) {
    throw new Error(`Invalid YAML: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = AutomationFileFrontmatter.safeParse(raw ?? {});
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  const fm = parsed.data;
  const body = (match[2] ?? "").trim();
  return {
    id,
    frontmatter: fm,
    action: buildAction(fm, body),
    guards: AutomationGuards.parse(fm.guards ?? {}),
    workKey: fm.workKey ?? `automation:${id}`,
    unknownFields: unknownKeys(raw, fm),
  };
}

function buildAction(fm: AutomationFileFrontmatter, body: string): AutomationAction {
  switch (fm.action) {
    case "start_session":
      if (!body) throw new Error("The Markdown body (the prompt) is empty");
      return {
        type: "start_session",
        prompt: body,
        ...(fm.title ? { title: fm.title } : {}),
        ...(fm.provider ? { provider: fm.provider } : {}),
        ...(fm.model ? { model: fm.model } : {}),
        ...(fm.effort ? { effort: fm.effort } : {}),
        ...(fm.autonomy ? { autonomy: fm.autonomy } : {}),
      };
    case "message_pm":
      if (!body) throw new Error("The Markdown body (the message) is empty");
      return { type: "message_pm", message: body };
    case "triage":
      return {
        type: "triage",
        ...(fm.policy ? { policy: fm.policy } : {}),
        ...(body ? { instructions: body } : {}),
      };
  }
}

/** Most of an automation file that is read, and of its frontmatter: YAML takes far longer to
 * parse than to read, and these are read again every minute. */
const MAX_FILE_BYTES = LIMITS.maxFileChars;
const MAX_FRONTMATTER_CHARS = 16 * 1024;
const MAX_FILES = 200;

/**
 * One automation file's text. Only a plain file of a normal size: a device or a pipe would never
 * end. In a repository (`noLinks`) also none reached through a link, which can point anywhere.
 */
function readAutomationFile(path: string, noLinks: boolean): string {
  const info = noLinks ? lstatSync(path) : statSync(path);
  if (info.isSymbolicLink()) throw new Error("A link: put the file itself here");
  if (!info.isFile()) throw new Error("Not a plain file");
  const real = noLinks
    ? join(realpathSync.native(dirname(path)), basename(path))
    : realpathSync.native(path);
  try {
    return readRealFile(real, MAX_FILE_BYTES).toString("utf8");
  } catch (error) {
    if (error instanceof WorkspaceFsError && error.code === "too_large") {
      throw new Error(`Larger than ${MAX_FILE_BYTES / 1024} KB`);
    }
    throw error;
  }
}

/**
 * Every `*.md` file in `dir` (sorted), parsed; invalid files become errors. `fromRepository`: a
 * project's folder, which whoever writes to the repository fills, so links are refused.
 */
export function readAutomationDir(
  dir: string,
  opts: { fromRepository?: boolean } = {},
): {
  files: { path: string; parsed: ParsedAutomationFile }[];
  errors: AutomationFileError[];
} {
  const files: { path: string; parsed: ParsedAutomationFile }[] = [];
  const errors: AutomationFileError[] = [];
  if (!existsSync(dir)) return { files, errors };
  const noLinks = opts.fromRepository === true;
  if (noLinks && [dirname(dir), dir].some((d) => lstatSync(d).isSymbolicLink())) {
    return { files, errors: [{ path: dir, message: "A link: put the folder itself here" }] };
  }
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.toLowerCase().endsWith(".md"));
  } catch (error) {
    errors.push({ path: dir, message: error instanceof Error ? error.message : String(error) });
    return { files, errors };
  }
  names.sort();
  if (names.length > MAX_FILES) {
    errors.push({ path: dir, message: `Only the first ${MAX_FILES} files are read` });
  }
  for (const name of names.slice(0, MAX_FILES)) {
    const path = join(dir, name);
    try {
      files.push({
        path,
        parsed: parseAutomationMarkdown(readAutomationFile(path, noLinks), fileStemToId(name)),
      });
    } catch (error) {
      errors.push({ path, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return { files, errors };
}

/** A parsed file as a template. */
export function toTemplate(
  file: { path: string; parsed: ParsedAutomationFile },
  source: AutomationTemplate["source"],
): AutomationTemplate {
  const { parsed } = file;
  return {
    id: parsed.id,
    name: parsed.frontmatter.name,
    description: parsed.frontmatter.description ?? null,
    source,
    path: file.path,
    trigger: parsed.frontmatter.trigger,
    action: parsed.action,
    guards: parsed.guards,
    workKey: parsed.workKey,
    starter: parsed.frontmatter.starter,
    requiresGithub: parsed.frontmatter.requiresGithub,
  };
}

/**
 * The built-in templates folder: `dist/templates/automations` next to the CLI bundle (checked
 * first, so an installed package never picks up an unrelated folder), or
 * `apps/server/templates/automations` in the workspace.
 */
export function findTemplatesDir(explicit?: string): string | null {
  const here = import.meta.dirname;
  const candidates = [
    explicit,
    resolve(here, "templates/automations"),
    resolve(here, "../../../templates/automations"),
  ].filter((c): c is string => Boolean(c));
  return candidates.find((c) => existsSync(c)) ?? null;
}
