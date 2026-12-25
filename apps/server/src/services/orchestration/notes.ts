import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readRealFile, WorkspaceFsError, writeFileDurably } from "@agent-rishi/providers";
import { ServiceError } from "../errors";
import type { ProjectService } from "../projects/project-service";

/** Relative path of a project's PM notes. */
export const NOTES_PATH = ".agent-rishi/notes.md";
const MAX_BYTES = 200_000;
/** Heading of the notes the PM wrote in turns the user didn't start; always the last ones. */
export const UNCONFIRMED_NOTES = "## Unconfirmed (noted in turns the user didn't start)";

const tooLarge = () =>
  new ServiceError(413, "notes_too_large", "Project notes are limited to 200 KB");
const notPlain = () =>
  new ServiceError(
    409,
    "notes_not_a_file",
    `${NOTES_PATH} must be a plain file in the project, not a link`,
  );

/**
 * The PM's durable notes for a project, in the repo's `.agent-rishi/notes.md` next to the other
 * project files (`project.json`, `VISION.md`), so they stay readable and editable. Written by
 * the server on the PM's behalf: the PM itself has no write access to the repo.
 */
export class ProjectNotes {
  constructor(private readonly projects: ProjectService) {}

  path(projectId: string): string {
    return join(this.projects.get(projectId).path, NOTES_PATH);
  }

  /**
   * The notes, or "" when there are none. The file is in the repository, which a branch or an
   * agent can change: a link (to the file or its folder), anything but a plain file, or more
   * than 200 KB is refused.
   */
  read(projectId: string): string {
    const file = this.checked(projectId);
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) return "";
    if (!info.isFile()) throw notPlain();
    if (info.size > MAX_BYTES) throw tooLarge();
    // The path as the disk has it (the project's own folder may be reached through a link).
    const real = join(realpathSync.native(dirname(file)), basename(file));
    try {
      return readRealFile(real, MAX_BYTES).toString("utf8");
    } catch (error) {
      if (!(error instanceof WorkspaceFsError)) throw error;
      throw error.code === "too_large" ? tooLarge() : notPlain();
    }
  }

  /** The notes file's path, after refusing a link at its folder or the file itself. */
  private checked(projectId: string): string {
    const file = this.path(projectId);
    for (const p of [dirname(file), file]) {
      if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) throw notPlain();
    }
    return file;
  }

  /**
   * The notes without the unconfirmed ones: what the memory and briefs for agents may carry.
   */
  confirmed(projectId: string): string {
    return sections(this.read(projectId)).confirmed;
  }

  /**
   * Add what the PM noted in a turn the user didn't start, which can come from a stranger's issue:
   * under a heading of its own, at the end. The PM reads it with the rest, but it goes nowhere
   * else until a turn of the user's moves it up.
   */
  addUnconfirmed(projectId: string, content: string): string {
    const { confirmed, unconfirmed } = sections(this.read(projectId));
    const plain = content.trim().replaceAll(UNCONFIRMED_NOTES, "");
    return this.save(projectId, confirmed, [unconfirmed, plain].filter(Boolean).join("\n\n"));
  }

  /** Replace the notes or append a section to the confirmed ones; returns the new content. */
  write(projectId: string, content: string, mode: "replace" | "append"): string {
    if (mode === "replace") return this.save(projectId, content.trim(), "");
    const { confirmed, unconfirmed } = sections(this.read(projectId));
    const next = [confirmed, content.trim()].filter(Boolean).join("\n\n");
    return this.save(projectId, next, unconfirmed);
  }

  private save(projectId: string, confirmed: string, unconfirmed: string): string {
    const parts = [confirmed, ...(unconfirmed ? [UNCONFIRMED_NOTES, unconfirmed] : [])];
    const next = `${parts.filter(Boolean).join("\n\n")}\n`;
    if (Buffer.byteLength(next, "utf8") > MAX_BYTES) throw tooLarge();
    writeFileDurably(this.checked(projectId), next);
    return next;
  }
}

/** The notes before and after the heading of the unconfirmed ones, trimmed at their ends. */
function sections(notes: string): { confirmed: string; unconfirmed: string } {
  const at = notes.startsWith(UNCONFIRMED_NOTES) ? 0 : notes.indexOf(`\n${UNCONFIRMED_NOTES}`);
  if (at < 0) return { confirmed: notes.trimEnd(), unconfirmed: "" };
  return {
    confirmed: notes.slice(0, at).trimEnd(),
    unconfirmed: notes.slice(at).trim().slice(UNCONFIRMED_NOTES.length).trim(),
  };
}
