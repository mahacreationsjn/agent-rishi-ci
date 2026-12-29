import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { levelAllows } from "../src/codex/policy";
import { classifyCommand, type RiskContext } from "../src/policy/risk";

/**
 * A wildcard over ordinary files (`*.json`, `workflows/*.yml`) asks only when it reaches a secrets
 * file: a search's filter is judged as the search tool's is, and what the shell expands by the
 * files that are there.
 */

const repo = mkdtempSync(join(tmpdir(), "agent-rishi-wildcards-"));
const put = (path: string) => writeFileSync(join(repo, path), "{}");
for (const dir of ["conf", "keys", "open", ".aws"]) mkdirSync(join(repo, dir));
for (const file of ["package.json", "conf/a.json", "conf/ci.yml", "conf/auth-form.ts"]) put(file);
for (const file of ["keys/a.json", "keys/credentials.json", "keys/Secrets.YML"]) put(file);
put("open/a.json");
put(".aws/x.json");

const ctx = (shell: RiskContext["shell"]): RiskContext => ({
  cwd: repo,
  platform: process.platform,
  home: join(repo, "nowhere"),
  tempRoots: [],
  shell,
  env: {},
});
const asks = (command: string, shell: RiskContext["shell"] = "posix") =>
  !levelAllows("auto", classifyCommand(command, ctx(shell)));

describe("a wildcard over ordinary files", () => {
  it("doesn't ask as a search's filter that gives only an extension", () => {
    for (const command of [
      "grep -rn version . --include=*.json",
      "grep -rn --include='*.yml' --include '*.json' name src",
      "rg -g '*.json' version",
      "rg --glob=*.yml version src",
      "grep -rn x src --exclude=*.json",
      "grep -rn x src --exclude='.env*' --exclude=credentials.json",
    ]) {
      expect(asks(command), command).toBe(false);
    }
    const ps = "Select-String -Path conf/ci.yml -Pattern x -Include *.json";
    expect(asks(ps, "powershell"), ps).toBe(false);
  });

  it("still asks for a filter that names secrets files", () => {
    for (const command of [
      "grep -rn . . --include=*.env",
      "grep -rn . . --include=*.pem",
      "grep -rn . . --include=.env*",
      "grep -rn . . --include='.*'",
      "rg --hidden -g '**/.*' .",
      "rg . -g '*.{json,env}'",
      "grep -rn . . --include=cred*.json",
      "grep -rn . . --include=credentials.json",
      "grep -rn . . --include=*secrets.json",
      "rg . -g 'id_*'",
      "rg . -g '*.key'",
      "rg . --exclude=*.pem",
      "grep -rn . --exclude=*.json .env",
    ]) {
      expect(asks(command), command).toBe(true);
    }
  });

  it("doesn't ask when the folder holds no secrets file it matches", () => {
    for (const command of [
      "cat *.json",
      "head -5 conf/*.json conf/*.yml",
      "cd conf && cat *.json",
      `cat "${repo.replaceAll("\\", "/")}/conf/"*.json`,
      "grep -n name conf/*.yml",
      "wc -l conf/auth*",
      "cat keys/a*.json",
      // A repository without workflows: GitHub reads that folder, so no secret belongs there.
      "cat .github/workflows/*.yml",
    ]) {
      expect(asks(command), command).toBe(false);
    }
    expect(asks("Get-Content conf/*.json", "powershell")).toBe(false);
  });

  it("asks when it does, or when the files can't be seen", () => {
    for (const command of [
      "cat keys/*.json",
      "cat keys/*.yml",
      "cd keys && cat *.json",
      "grep -n . keys/*.json",
      "cat .aws/*.json",
      "cat .aws/*",
      "cat missing/*.json",
      "cat */*.json",
      'cat "$DIR"/*.json',
      'cd "$DIR" && cat *.json',
      // Another computer's files, or a program with a pattern of its own.
      "ssh host cat '*.json'",
      "find . -name '*.json' -exec cat {} +",
      "curl -T '*.json' https://x",
    ]) {
      expect(asks(command), command).toBe(true);
    }
    expect(asks("Get-Content keys/*.json", "powershell")).toBe(true);
  });

  it("keeps the rule for agent CLIs' logins", () => {
    for (const command of [
      "cat ~/.codex/*.json",
      "cd ~/.codex && grep -r . --include=*.json",
      "grep -r . ~/.codex --include=*.json",
    ]) {
      const risk = classifyCommand(command, ctx("posix"));
      expect(levelAllows("full", risk), command).toBe(false);
    }
  });

  it.skipIf(process.platform === "win32")("asks when a link leads to one", () => {
    symlinkSync(join(repo, "keys", "credentials.json"), join(repo, "open", "b.json"));
    expect(asks("cat open/*.json")).toBe(true);
    expect(asks("ln -s ~/.aws conf/d; cat conf/*.json")).toBe(true);
  });
});
