import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileDurably } from "@agent-rishi/providers";
import { ServiceError } from "../errors";
import type { ProjectService } from "../projects/project-service";

/** Relative path of a project's PM notes. */
export const NOTES_PATH = ".agent-rishi/notes.md";
const MAX_BYTES = 200_000;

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
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(MAX_BYTES + 1);
      const read = readSync(fd, buf, 0, buf.length, 0);
      if (read > MAX_BYTES) throw tooLarge();
      return buf.subarray(0, read).toString("utf8");
    } finally {
      closeSync(fd);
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

  /** Replace the notes or append a section; returns the new content. */
  write(projectId: string, content: string, mode: "replace" | "append"): string {
    const current = mode === "append" ? this.read(projectId) : "";
    const next =
      mode === "append" && current.trim()
        ? `${current.replace(/\s*$/, "")}\n\n${content.trim()}\n`
        : `${content.trim()}\n`;
    if (Buffer.byteLength(next, "utf8") > MAX_BYTES) throw tooLarge();
    const file = this.checked(projectId);
    writeFileDurably(file, next);
    return next;
  }
}
