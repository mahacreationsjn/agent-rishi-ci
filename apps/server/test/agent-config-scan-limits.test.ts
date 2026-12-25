import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FILES_UNDER_MAX, filesUnder } from "../src/services/agent-config/discovery";
import { atomicWrite } from "../src/services/agent-config/files";
import { readHead } from "../src/services/agent-config/paths";
import { commandInfo } from "../src/services/agent-config/slash-commands";

/** A repository chooses what is in its `.claude/commands`, so a scan of it has limits. */
describe("scanning a repository's commands", () => {
  it("lists at most a fixed number of files", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-rishi-commands-"));
    mkdirSync(join(dir, "a"));
    for (let i = 0; i < FILES_UNDER_MAX + 20; i++) writeFileSync(join(dir, "a", `c${i}.md`), "x");
    expect(filesUnder(dir)).toHaveLength(FILES_UNDER_MAX);
  });

  it("reads files alone, never what only looks like one", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-rishi-commands-"));
    expect(() => readHead(dir, 100)).toThrow();
    if (process.platform === "win32") return;
    // Opening a pipe nobody writes to would wait for ever.
    const pipe = join(dir, "SKILL.md");
    execFileSync("mkfifo", [pipe]);
    expect(() => readHead(pipe, 100)).toThrow();
  });

  it.skipIf(process.platform === "win32")("keeps a settings file as private as it was", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-rishi-commands-"));
    const file = join(dir, "config.toml");
    const mode = () => statSync(file).mode & 0o777;
    atomicWrite(file, "a", { private: true });
    expect(mode()).toBe(0o600);
    chmodSync(file, 0o640);
    atomicWrite(file, "b", { private: true });
    expect(mode()).toBe(0o640);
  });

  it("reads only the start of a command file", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-rishi-commands-"));
    const file = join(dir, "big.md");
    writeFileSync(file, `---\ndescription: Big one\n---\n${"x".repeat(5_000_000)}`);
    expect(commandInfo(file).description).toBe("Big one");
  });
});
