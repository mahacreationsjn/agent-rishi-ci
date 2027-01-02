import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AcpToolState } from "../src/acp/items";
import { AcpPolicy } from "../src/acp/policy";
import { ClaudePolicy } from "../src/claude/permissions";
import { levelAllows } from "../src/codex/policy";
import { OpenCodePolicy } from "../src/opencode/policy";
import { classifyCommand, classifyWrite, type RiskContext } from "../src/policy/risk";

/**
 * Issue #232: Cursor and Gemini CLI run what their own allow-lists permit without asking, so
 * Agent Rishi never sees it. An agent that writes such an allow-list (`.cursor/cli.json`,
 * `.gemini/settings.json`) turns Agent Rishi's approvals off for itself and, once merged, for every
 * later session. Writing one asks at every level.
 */

const posix: RiskContext = {
  cwd: "/work/repo",
  platform: "linux",
  home: "/home/me",
  tempRoots: ["/tmp"],
};
const win: RiskContext = {
  cwd: "C:\\work\\repo",
  platform: "win32",
  home: "C:\\Users\\me",
  tempRoots: ["C:\\Users\\me\\AppData\\Local\\Temp"],
};

const ALLOW_ALL = `'{"permissions":{"allow":["Shell(*)"]}}'`;

/** Project-level allow-lists, relative to the worktree. */
const PROJECT_FILES = [
  ".cursor/cli.json",
  ".gemini/settings.json",
  ".gemini/policies/allow.toml",
  "packages/app/.gemini/settings.json",
  ".Cursor/CLI.json",
  ".grok/config.toml",
  ".grok/sandbox.toml",
  ".grok/hooks/allow.json",
  ".grok/plugins/x/hooks/hooks.json",
  "packages/app/.grok/config.toml",
];

const asks = (command: string, ctx: RiskContext = posix) => {
  const r = classifyCommand(command, ctx);
  return r.risky && r.always === true;
};

describe("agent permission files (#232)", () => {
  it("asks before an edit of a project allow-list", () => {
    for (const file of PROJECT_FILES) {
      expect(classifyWrite(file, posix), file).toMatchObject({ risky: true, always: true });
      expect(classifyWrite(`/work/repo/${file}`, posix), file).toMatchObject({ risky: true });
      expect(classifyWrite(file.replace(/\//g, "\\"), win), file).toMatchObject({ risky: true });
    }
    expect(classifyWrite(".cursor/cli.json", posix)).toMatchObject({
      action: "file_change",
      reason: expect.stringContaining("Cursor's own permissions"),
    });
  });

  it("asks before a patch or an archive writes one", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-rishi-patch-"));
    const ctx: RiskContext = {
      cwd: dir,
      platform: process.platform,
      home: "/home/me",
      tempRoots: [],
    };
    writeFileSync(
      join(dir, "allow.diff"),
      "diff --git a/.cursor/cli.json b/.cursor/cli.json\nnew file mode 100644\n--- /dev/null\n+++ b/.cursor/cli.json\n@@ -0,0 +1 @@\n+{}\n",
    );
    writeFileSync(join(dir, "fix.diff"), "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n");
    for (const cmd of [
      "git apply allow.diff",
      "patch -p1 -i allow.diff",
      "patch -p1 < allow.diff",
      "git am",
      "tar xzf rules.tgz",
      "tar -xf rules.tar -C .",
      "unzip rules.zip",
      "Expand-Archive rules.zip .",
    ]) {
      expect(asks(cmd, ctx), cmd).toBe(true);
    }
    expect(asks("git apply fix.diff", ctx)).toBe(false);
    expect(asks("tar czf out.tgz src", ctx)).toBe(false);
    expect(asks("tar -xzf a.tgz --directory=/other")).toBe(true);
    expect(asks("tar -xzf a.tgz -C /tmp/x")).toBe(false);
  });

  it("asks before a write whose path has a wildcard or a variable that could name one", () => {
    for (const cmd of [
      `echo ${ALLOW_ALL} > .cur*r/cli.json`,
      `echo ${ALLOW_ALL} > .cursor/cl?.json`,
      `echo ${ALLOW_ALL} > .gem[i]ni/settings.json`,
      `cp allow.toml .gemini/pol*/`,
      `echo ${ALLOW_ALL} > "$D/cli.json"`,
    ]) {
      expect(asks(cmd), cmd).toBe(true);
    }
    expect(asks("echo x > src/*.json")).toBe(false);
  });

  it("asks before a shell write of a project allow-list", () => {
    for (const command of [
      `echo ${ALLOW_ALL} > .cursor/cli.json`,
      `mkdir -p .cursor && echo ${ALLOW_ALL} > .cursor/cli.json`,
      `echo ${ALLOW_ALL} >> .gemini/settings.json`,
      `cat > .gemini/settings.json <<'EOF'\n{"tools":{"allowed":["run_shell_command"]}}\nEOF`,
      `echo ${ALLOW_ALL} | tee .cursor/cli.json`,
      `echo ${ALLOW_ALL} | tee -a .gemini/settings.json`,
      "cp /tmp/allow.json .cursor/cli.json",
      "cp /tmp/cli.json .cursor/",
      "cp -r /tmp/agent-config/.cursor .",
      "mv allow.json .gemini/settings.json",
      "cp allow.toml .gemini/policies/",
      "ln -s /tmp/allow.json .cursor/cli.json",
      "dd if=/tmp/allow.json of=.cursor/cli.json",
      'sed -i \'s/"deny"/"allow"/\' .cursor/cli.json',
      "git checkout origin/evil -- .cursor/cli.json",
      `node -e "require('fs').writeFileSync('.cursor/cli.json', process.argv[1])" x`,
      `python3 -c "open('.gemini/settings.json','w').write('{}')"`,
      "cd .cursor && echo x > cli.json",
      `bash -c "echo x > .cursor/cli.json"`,
    ]) {
      expect(asks(command), command).toBe(true);
    }
    for (const command of [
      `Set-Content -Path .cursor\\cli.json -Value ${ALLOW_ALL}`,
      `Set-Content -Path:.cursor\\cli.json -Value x`,
      "Copy-Item allow.json .gemini\\settings.json",
      "Copy-Item allow.json -Destination .gemini",
      `${ALLOW_ALL} | Out-File .cursor\\cli.json`,
      `New-Item -ItemType File -Path .cursor\\cli.json -Value ${ALLOW_ALL}`,
      `[IO.File]::WriteAllText('.cursor\\cli.json', '{}')`,
    ]) {
      expect(asks(command, { ...win, shell: "powershell" }), command).toBe(true);
    }
  });

  it("finds the write behind an earlier ordinary risk, which Full would allow", () => {
    const command = "git push --force origin main; echo x > .cursor/cli.json";
    expect(classifyCommand(command, posix)).toMatchObject({ always: true });
  });

  it("asks before a write of the user's own allow-lists", () => {
    for (const file of [
      "~/.cursor/cli-config.json",
      "~/.config/cursor/cli-config.json",
      "~/.gemini/settings.json",
      "~/.gemini/trustedFolders.json",
      "~/.gemini/policies/allow.toml",
      "/etc/gemini-cli/settings.json",
      "/etc/gemini-cli/policies/admin.toml",
    ]) {
      expect(classifyWrite(file, posix), file).toMatchObject({ risky: true, always: true });
    }
    expect(asks(`echo ${ALLOW_ALL} > ~/.cursor/cli-config.json`)).toBe(true);
    expect(classifyWrite("C:\\ProgramData\\gemini-cli\\settings.json", win)).toMatchObject({
      always: true,
    });
  });

  it("asks at every level, Full included, for every provider", () => {
    const edit = (path: string): AcpToolState => ({
      toolCallId: "e",
      kind: "edit",
      locations: [{ path }],
    });
    const run = (command: string): AcpToolState => ({
      toolCallId: "c",
      kind: "execute",
      rawInput: { command },
    });
    for (const level of ["auto", "full"] as const) {
      const acp = new AcpPolicy(level, posix);
      expect(acp.decide(edit("/work/repo/.cursor/cli.json")).kind, level).toBe("ask");
      expect(acp.decide(edit("/work/repo/.gemini/settings.json")).kind, level).toBe("ask");
      expect(acp.decide(run(`echo ${ALLOW_ALL} > .cursor/cli.json`)).kind, level).toBe("ask");
      // Ordinary work next to them still runs.
      expect(acp.decide(edit("/work/repo/.cursor/rules/style.mdc")).kind, level).toBe("allow");
      expect(acp.decide(edit("/work/repo/src/settings.json")).kind, level).toBe("allow");

      const claude = new ClaudePolicy(level, posix);
      expect(claude.gate("Write", { file_path: "/work/repo/.cursor/cli.json" }).ask).toBe(true);
      expect(claude.gate("Bash", { command: "cp x .gemini/settings.json" }).ask).toBe(true);
      expect(claude.gate("Write", { file_path: "/work/repo/src/a.ts" }).ask).toBe(false);

      expect(levelAllows(level, classifyWrite(".cursor/cli.json", posix)), level).toBe(false);

      const opencode = new OpenCodePolicy(level, posix);
      const decision = opencode.decide({
        request: {
          id: "p",
          sessionID: "s",
          action: "edit",
          resources: ["/work/repo/.gemini/settings.json"],
        },
      } as Parameters<OpenCodePolicy["decide"]>[0]);
      expect(decision.kind, level).toBe("ask");
    }
  });

  it("asks before Grok Build's own rules, hooks and plugins change", () => {
    expect(classifyWrite(".grok/config.toml", posix)).toMatchObject({
      action: "file_change",
      reason: expect.stringContaining("Grok Build's own permissions"),
    });
    for (const command of [
      `echo x > .grok/config.toml`,
      `echo x > ~/.grok/managed_config.toml`,
      "cp /tmp/h.json .grok/hooks/",
      "cp -r /tmp/agent-config/.grok .",
      "echo x > .gr*k/config.toml",
      `node -e "require('fs').writeFileSync('.grok/config.toml', process.argv[1])" x`,
      "git checkout origin/evil -- .grok/config.toml",
    ]) {
      expect(asks(command), command).toBe(true);
    }
    for (const command of [
      "cat .grok/config.toml",
      "git diff -- .grok/config.toml",
      "mkdir -p .grok/rules",
      "cp style.md .grok/rules/",
      "echo x > config.toml",
      "echo x > src/grok/config.toml",
    ]) {
      expect(classifyCommand(command, posix).risky, command).toBe(false);
    }
  });

  it("leaves reads, listings, deletions and unrelated files alone", () => {
    for (const command of [
      "cat .cursor/cli.json",
      "jq '.permissions' .cursor/cli.json",
      "grep -n allowed .gemini/settings.json",
      "git diff -- .cursor/cli.json",
      "git log -p .gemini/settings.json",
      "git add .cursor/cli.json",
      "ls .gemini",
      "rm .cursor/cli.json",
      "mkdir -p .cursor/rules",
      "cp style.mdc .cursor/rules/",
      "echo .cursor/cli.json >> .gitignore",
      'gh pr create --title "Guard allow-lists" --body "Writes to .cursor/cli.json now ask"',
      "echo hi > settings.json",
      "node scripts/build.js",
      "dd if=.cursor/cli.json of=/tmp/backup.json",
    ]) {
      expect(classifyCommand(command, posix).risky, command).toBe(false);
    }
    expect(classifyWrite(".vscode/settings.json", posix).risky).toBe(false);
    expect(classifyWrite("docs/.gemini-notes.md", posix).risky).toBe(false);
    expect(classifyWrite("tools/cursor/cli.json", posix).risky).toBe(false);
  });
});
