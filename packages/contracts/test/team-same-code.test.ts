import { describe, expect, it } from "vitest";
import { MAX_CONTEXT_FILES, TeamDefinitionFile, teamSharedLine } from "../src";

const team = <T extends object>(over: T) => ({
  kind: "team",
  version: 1,
  id: "council",
  name: "Council",
  steps: [{ kind: "role", id: "research", role: "researcher" }],
  ...over,
});
const context = (...files: string[]) => TeamDefinitionFile.safeParse(team({ context: files }));

describe("the code and background a team file names", () => {
  it("takes a commit and the project's files, and needs neither", () => {
    const file = team({ code: "commit", context: ["docs/foundation.md", "గమనికలు/ఒకటి.md"] });
    expect(TeamDefinitionFile.parse(file)).toMatchObject({ code: "commit", context: file.context });
    const plain = TeamDefinitionFile.parse(team({}));
    expect("code" in plain || "context" in plain).toBe(false);
    expect(TeamDefinitionFile.safeParse(team({ code: "main" })).success).toBe(false);
  });

  it("refuses a path that isn't plainly one inside the project", () => {
    for (const path of [
      "",
      " ",
      "/etc/passwd",
      "../secret.md",
      "docs/../../secret.md",
      "docs/./a.md",
      "docs//a.md",
      "docs/",
      "C:/Users/a.md",
      "docs\\a.md",
      "docs/a.md:stream",
      "docs/a\nb.md",
      ".git/config",
      "docs/.GIT/config",
    ]) {
      expect(context(path).success, path).toBe(false);
    }
  });

  it("refuses the same file twice, an empty list and too many files", () => {
    expect(context("a.md", "a.md").success).toBe(false);
    expect(context().success).toBe(false);
    const many = Array.from({ length: MAX_CONTEXT_FILES + 1 }, (_, i) => `docs/${i}.md`);
    expect(context(...many).success).toBe(false);
    expect(context(...many.slice(1)).success).toBe(true);
  });
});

describe("what a run says its roles share", () => {
  const commit = "0123456789abcdef0123456789abcdef01234567";
  it("names the commit and what isn't in it", () => {
    expect(teamSharedLine({})).toBeNull();
    expect(teamSharedLine({ code: { commit, uncommitted: 0 } })).toBe(
      "Every role reads commit 01234567.",
    );
    expect(teamSharedLine({ code: { commit, uncommitted: 1 } })).toContain(
      "1 uncommitted change isn't in it",
    );
    expect(teamSharedLine({ code: { commit, uncommitted: 3 } })).toContain(
      "3 uncommitted changes aren't in it",
    );
  });

  it("names the background files", () => {
    const file = (path: string) => ({ path, bytes: 1, sha256: "a".repeat(64) });
    const background = [file("docs/a.md"), file("docs/b.md")];
    expect(teamSharedLine({ background })).toBe("Every role was given docs/a.md, docs/b.md.");
    expect(teamSharedLine({ background, code: { commit, uncommitted: 0 } })).toBe(
      "Every role reads commit 01234567. Every role was given docs/a.md, docs/b.md.",
    );
  });
});
