import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NOTES_PATH, ProjectNotes } from "../src/services/orchestration/notes";
import type { ProjectService } from "../src/services/projects/project-service";

/**
 * The notes file is in the repository, which a branch or an agent can change: the server reads
 * it as a plain file of the project only, and at most 200 KB of it.
 */
function notesIn(root: string) {
  return new ProjectNotes({ get: () => ({ path: root }) } as unknown as ProjectService);
}

describe("project notes file", () => {
  it("is read when it is a plain file of the project", () => {
    const root = mkdtempSync(join(tmpdir(), "agent-rishi-notes-"));
    mkdirSync(join(root, ".agent-rishi"));
    writeFileSync(join(root, NOTES_PATH), "- keep tests green\n");
    expect(notesIn(root).read("p")).toBe("- keep tests green\n");
  });

  it("refuses a file larger than notes may be", () => {
    const root = mkdtempSync(join(tmpdir(), "agent-rishi-notes-"));
    mkdirSync(join(root, ".agent-rishi"));
    writeFileSync(join(root, NOTES_PATH), "x".repeat(300_000));
    expect(() => notesIn(root).read("p")).toThrow(/200 KB/);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a link out of the project, to read or write",
    () => {
      const root = mkdtempSync(join(tmpdir(), "agent-rishi-notes-"));
      const outside = mkdtempSync(join(tmpdir(), "agent-rishi-outside-"));
      writeFileSync(join(outside, "secret"), "token");
      mkdirSync(join(root, ".agent-rishi"));
      symlinkSync(join(outside, "secret"), join(root, NOTES_PATH));
      expect(() => notesIn(root).read("p")).toThrow(/plain file/);
      const other = mkdtempSync(join(tmpdir(), "agent-rishi-notes-"));
      symlinkSync(outside, join(other, ".agent-rishi"));
      expect(() => notesIn(other).write("p", "x", "replace")).toThrow(/plain file/);
    },
  );
});
