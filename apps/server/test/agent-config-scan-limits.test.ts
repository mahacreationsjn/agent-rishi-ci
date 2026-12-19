import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FILES_UNDER_MAX, filesUnder } from "../src/services/agent-config/discovery";
import { commandInfo } from "../src/services/agent-config/slash-commands";

/** A repository chooses what is in its `.claude/commands`, so a scan of it has limits. */
describe("scanning a repository's commands", () => {
  it("lists at most a fixed number of files", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-rishi-commands-"));
    mkdirSync(join(dir, "a"));
    for (let i = 0; i < FILES_UNDER_MAX + 20; i++) writeFileSync(join(dir, "a", `c${i}.md`), "x");
    expect(filesUnder(dir)).toHaveLength(FILES_UNDER_MAX);
  });

  it("reads only the start of a command file", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-rishi-commands-"));
    const file = join(dir, "big.md");
    writeFileSync(file, `---\ndescription: Big one\n---\n${"x".repeat(5_000_000)}`);
    expect(commandInfo(file).description).toBe("Big one");
  });
});
