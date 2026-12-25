import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { type Project, parseVision, type VisionResponse } from "@agent-rishi/contracts";
import { readRealFile, writeFileDurably } from "@agent-rishi/providers";
import { conflict, errorMessage } from "../errors";
import { resolveInside } from "../files/path-guard";
import type { FactoryContext } from "./context";

export { parseProtectedAreas, parseVision } from "@agent-rishi/contracts";

/**
 * The project vision (§10.1): `.agent-rishi/VISION.md`, required for the software and dark factory.
 * Sections are `##` headings; bullets under them are the entries. Protected areas become path
 * globs (anything in backticks, or that looks like a path) and topics (plain words).
 */

export const VISION_TEMPLATE = `# Vision

Describe what this project is for. The factory scores every piece of work against this file.

## Goals
- What should this project achieve in the next months?

## Target users
- Who uses it, and what do they need?

## Principles
- Small, well-tested changes
- Keep the public API stable

## Out of scope
- Things the factory must never propose

## Quality bar
- Every behaviour change comes with tests
- CI is green before merge

## Protected areas
Paths (globs in backticks) and topics that always need a human. The factory never merges
changes that touch them; they go to your inbox.
- \`**/auth/**\`
- \`**/migrations/**\`
- \`.github/workflows/**\`
- \`LICENSE\`
- payments
- licensing
`;

/** Paths that deploy or release, protected unless `allowDeploys` is on. */
export const DEPLOY_GLOBS = [
  ".github/workflows/*deploy*",
  ".github/workflows/*release*",
  ".github/workflows/*publish*",
  "**/Dockerfile",
  "**/fly.toml",
  "**/vercel.json",
  "**/netlify.toml",
];

/** True when `topic` appears as a word or phrase in `text`. */
export function mentionsTopic(text: string, topic: string): boolean {
  const escaped = topic
    .normalize("NFC")
    .replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")
    .replace(/\s+/g, "\\s+");
  // Not `\b`, which knows only ASCII letters: a topic may be in any language, or end in a sign.
  const word = "[\\p{L}\\p{M}\\p{N}_]";
  return new RegExp(`(?<!${word})${escaped}(?!${word})`, "iu").test(text.normalize("NFC"));
}

/** A vision is a page or two; every brief carries it. */
const MAX_VISION_BYTES = 200_000;
const CASE_BLIND = process.platform === "win32" || process.platform === "darwin";

/**
 * The vision's path in the main checkout, which must be a plain file of the project's own: a merged
 * change could make it, or a folder on the way, a link to something private, and its text goes
 * into prompts. Returns the real path; null when there is no file yet.
 */
function visionFile(project: Project): { file: string; real: string | null } {
  const file = resolveInside(project.path, project.visionPath);
  const isLink = () =>
    conflict(
      `The vision (${project.visionPath}) is a link, or is reached through one: make it a plain file`,
      "vision_is_link",
    );
  const root = realpathSync.native(project.path);
  const own = join(root, relative(resolve(project.path), file));
  // The nearest thing on the way that exists: the file, or the folder it will be made in.
  let at = file;
  let expected = own;
  while (!lstatSync(at, { throwIfNoEntry: false }) && at !== resolve(project.path)) {
    at = dirname(at);
    expected = dirname(expected);
  }
  let real: string;
  try {
    real = realpathSync.native(at);
  } catch {
    throw isLink();
  }
  const same = CASE_BLIND ? real.toLowerCase() === expected.toLowerCase() : real === expected;
  if (!same) throw isLink();
  return { file, real: at === file ? real : null };
}

/** Read the vision; the template (and `exists: false`) when the file is missing. */
export function readVision(project: Project): VisionResponse {
  const { real } = visionFile(project);
  const contents = real ? readRealFile(real, MAX_VISION_BYTES).toString("utf8") : VISION_TEMPLATE;
  return {
    path: project.visionPath,
    exists: real !== null,
    contents,
    parsed: parseVision(contents),
  };
}

/** Write the vision atomically (in the main checkout; commit it to share it with agents). */
export function writeVision(project: Project, contents: string): VisionResponse {
  const { file } = visionFile(project);
  writeFileDurably(file, contents.endsWith("\n") ? contents : `${contents}\n`);
  return readVision(project);
}

/**
 * Save the vision and, in a GitHub project, commit it through a small PR (`agent-rishi/vision`).
 * A failed commit keeps the local save and reports `shareError`.
 */
export async function saveVision(
  ctx: FactoryContext,
  project: Project,
  contents: string,
): Promise<VisionResponse> {
  const saved = writeVision(project, contents);
  if (project.kind !== "github" || !ctx.github.isGithubProject(project.id)) return saved;
  try {
    const path = project.visionPath.replaceAll("\\", "/").replace(/^\.\//, "");
    const pr = await ctx.github.shareVision(project.id, path, saved.contents);
    return { ...saved, pr, shareError: null };
  } catch (error) {
    ctx.log?.(`factory: committing the vision: ${errorMessage(error)}`);
    return { ...saved, pr: null, shareError: errorMessage(error) };
  }
}
