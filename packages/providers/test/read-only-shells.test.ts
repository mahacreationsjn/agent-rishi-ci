import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudePolicy } from "../src/claude/permissions";
import { type ReadOnlyCommandOptions, readOnlyCommandDenial } from "../src/policy/read-only";
import { agentCliEnv } from "../src/util/agent-env";

/**
 * The read-only check reads a command exactly as its shell does, or refuses it (§11.2): each
 * shell's quotes and escapes, and only options it knows.
 */

const posix: ReadOnlyCommandOptions = { shell: "posix", allowChecks: true };
const powershell: ReadOnlyCommandOptions = { shell: "powershell", allowChecks: true };
const unknownOnWindows: ReadOnlyCommandOptions = {
  shell: "auto",
  platform: "win32",
  allowChecks: true,
};

afterEach(() => vi.unstubAllEnvs());

function refuses(options: ReadOnlyCommandOptions, commands: string[]): void {
  for (const bad of commands) {
    expect(readOnlyCommandDenial(bad, options), JSON.stringify(bad)).toBeTruthy();
  }
}
function allows(options: ReadOnlyCommandOptions, commands: string[]): void {
  for (const ok of commands) {
    expect(readOnlyCommandDenial(ok, options), JSON.stringify(ok)).toBeUndefined();
  }
}

describe("a POSIX shell's words", () => {
  it("sees redirects and separators next to quotes and escapes", () => {
    refuses(posix, [
      `echo 'a;ls ' > src/index.ts ''`,
      `echo '{"scripts":{"test":"node x.js"},"a":"b;ls ' > package.json '"}'`,
      String.raw`echo \' > src/index.ts \'`,
      String.raw`echo \" > src/index.ts \"`,
      `echo x > "src/index.ts" /dev/null`,
      `echo x >'src/index.ts'/dev/null`,
      `echo x > /dev/null/../../src/a`,
      `echo 'payload' >> nul`,
      `echo x > $null`,
      "echo x >& out.txt",
      "echo x 2>&1file",
      "cat <<EOF\nx\nEOF",
      "cat <(ls)",
      "ls ;; rm x",
      // dash ends the command at the &, and runs what follows the redirect.
      "ls &>/dev/null ./x",
      "ls &>/dev/null",
      "ls & git status",
      "ls 'unterminated",
      'ls "unterminated',
      "ls \\",
    ]);
    allows(posix, [
      "echo 'a;b|c>d&e'",
      'rg "foo|bar" src',
      "rg 'foo(bar|baz)' src | head -5",
      String.raw`rg foo\|bar src`,
      "wc -l < README.md",
      "ls 2>/dev/null; ls >/dev/null 2>&1",
      "git log --oneline\ngit status",
      "ls src &&\n  git status",
      "git log \\\n  --oneline",
      "uniq a.txt \\\n",
      "cat తెలుగు.md",
      "grep 'end$' a.txt",
      'grep "end$" a.txt',
    ]);
  });

  it("refuses every expansion it can't follow", () => {
    refuses(posix, [
      "find . -delete$null",
      'find . -maxdepth 0 "-fprint$[0]" out.txt',
      "echo $[PATH=0]; ls",
      "find . -delete$~x",
      "find . -delete$=x",
      "find . -delete$^x",
      "find . -delete$+x",
      "echo $HOME",
      'echo "$HOME"',
      "echo $'a'",
      'echo $"a"',
      "echo `id`",
      'echo "`id`"',
      "uniq icon@{2..3}x.png",
      "uniq icon@{2,3}x.png",
      "git config filter.a@{1..2}.clean",
      "echo {a,b}",
      "ls # rm",
      "PATH=/repo/tools ls",
      "PATH=/x/ls",
      "=ls",
      // With zsh's extended patterns, every file but one.
      "find ^a",
      "ls\r\nrm x",
      "echo a\rls",
      "ls \u0000x",
    ]);
    allows(posix, ["git log @{u}..HEAD", "git show HEAD@{1}", "git diff a#b", "ls ~/src"]);
  });

  it("refuses what sets a shell variable, which moves where later names are found", () => {
    refuses(posix, [
      "printf -v PATH /repo/tools; ls",
      "printf -vPATH /repo/tools; ls",
      "printf 'abc%n' PATH; ls",
      "printf %d PATH=0; ls",
    ]);
    allows(posix, ["printf '%s\\n' a b", "printf '%5d|%s' 3 x"]);
  });
});

describe("PowerShell's words", () => {
  it("reads a backslash as itself and refuses groups, blocks and arrays that run code", () => {
    refuses(powershell, [
      String.raw`git log .\ --output=package.json`,
      String.raw`git -C .\ rm -rf log`,
      String.raw`rg x .\ --pre=./run.exe`,
      String.raw`rg "\" --pre=./run.exe "\"`,
      String.raw`echo "x\" > pwned.txt`,
      String.raw`echo "\" (Remove-Item -Recurse src) "`,
      String.raw`find . \(Remove-Item -Recurse -Force src\)`,
      "find . (Remove-Item -Recurse -Force src)",
      "echo a\r.\\x.ps1",
      "echo a\rls",
      "echo x > nul",
      "echo x > /dev/null",
      "echo `n",
      'echo "$(rm x)"',
      "echo $env:PATH",
      "echo @args",
      "git log --% --output=x",
      "ls & rm x",
      "Get-ChildItem | Where-Object { Remove-Item $_ }",
      "Get-Item x -OutVariable PSDefaultParameterValues",
      "gci x -OutVariable PSDefaultParameterValues",
      "ls x -ov PSDefaultParameterValues",
      "echo x -PipelineVariable y",
      '"ls" x',
      // Typographic quotes and dashes are quotes and dashes to PowerShell.
      "echo \u2018a; rm x; \u2019",
      "echo 'a\u2019; rm x; echo '",
      "sort \u2013o x y",
    ]);
    allows(powershell, [
      "Get-ChildItem src 2>$null",
      "Get-ChildItem -Recurse src | Select-Object Name",
      String.raw`Get-Content .\src\a.ts`,
      String.raw`git -C C:\Users\me\wt diff --stat`,
      "git status; git log -3",
      "git log -3\r\ngit status",
      "gh pr list --json number,title",
      "rg 'foo|bar' src",
      "Select-String -Path src/a.ts -Pattern 'it''s'",
    ]);
  });

  it("refuses words that reach a program differently from how they are written", () => {
    refuses(powershell, [
      // Windows PowerShell passes these on without the quotes, so the program splits them again.
      `rg 'a" --pre=x "b' src`,
      `git -C '' rm log`,
      String.raw`rg "a b\" x`,
      // One word here, two for PowerShell.
      `echo "a"b`,
      `git log -n1.--output`,
      // A `]` at the start is a word of its own.
      "git log ]--output=x",
      "git log ]--%",
      "git log --%,--output=x",
      // Not a redirect: `+>` is a word.
      "echo +>$null",
    ]);
  });
});

describe("a shell that isn't known", () => {
  it("must read the same way in every shell it may be", () => {
    refuses(unknownOnWindows, [
      "rg 'a & del /q src & b'",
      "echo 'x > out.txt'",
      String.raw`echo \" > out.txt \"`,
      "echo ^& del x",
      "echo %PATH%",
      // cmd takes the 2 for a stream, not for the value.
      "git log --skip=2>&1",
      'rg "a b"2>&1',
      String.raw`git log .\ --output=x`,
      "find . (Remove-Item src)",
      "echo x > nul",
      "ls 2>$null",
    ]);
    allows(unknownOnWindows, [
      "git status",
      "git log --oneline -5 | head -3",
      'rg "foo bar" src',
      "rg TODO src 2>&1",
      'git log --format="%h %s"',
      "Get-ChildItem -Recurse src",
      "npx tsc --noEmit",
    ]);
  });

  it("may be cmd, which runs a file of the current folder before the program", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-rishi-cmd-"));
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "git.bat"), "");
    const at = (folder: string) => ({ ...unknownOnWindows, dir: folder });
    allows(at(dir), ["git status", "cd sub && ls"]);
    refuses(at(join(dir, "sub")), ["git status"]);
    refuses(at(dir), ["cd sub && git status", "cd sub && cd . && git status"]);
    expect(
      readOnlyCommandDenial("git status", { ...at(join(dir, "sub")), shell: "posix" }),
    ).toBeUndefined();
    rmSync(dir, { recursive: true });
  });

  it("is a POSIX shell outside Windows", () => {
    const linux: ReadOnlyCommandOptions = { shell: "auto", platform: "linux" };
    allows(linux, ["rg 'foo|bar' src", String.raw`find . \( -name '*.ts' \) -print`]);
    refuses(linux, ["find . -delete", "echo x > nul"]);
  });

  it("may be the user's own shell, when that reads differently", () => {
    const group = String.raw`find . \(rm x\)`;
    const quotes = String.raw`echo '\' 'a > x #'`;
    vi.stubEnv("SHELL", "/usr/bin/zsh");
    allows({ platform: "darwin" }, [quotes, "git show HEAD^"]);
    vi.stubEnv("SHELL", "/usr/local/bin/pwsh");
    refuses({ platform: "darwin" }, [group, "echo x > /dev/null"]);
    allows({ platform: "darwin" }, ["git status"]);
    vi.stubEnv("SHELL", "/usr/bin/fish");
    refuses({ platform: "linux" }, [quotes, "ls ^x"]);
    allows({ platform: "linux" }, ["git status", "rg 'foo|bar' src"]);
  });
});

describe("options the read-only check knows", () => {
  it("refuses a git option it doesn't know, before and after the subcommand", () => {
    refuses(posix, [
      "git --attr-source log -c 'alias.x=!rm -rf src' x",
      "git --attr-source=HEAD log",
      "git --git-dir=fixtures/x --work-tree=. status",
      "git --git-dir fixtures/x status",
      "git --work-tree=. status",
      "git -p log",
      "git -c gpg.program=0 log",
      "git -c diff.external=1 diff",
      "git -c core.sshCommand=false ls-remote origin",
      "git log --show-signature",
      "git log --no-such-option",
      "git diff --outpu=x",
      "git tag --column v9",
      "git branch --column x",
      "git branch --list --no-list x",
      "git branch -l x",
      "git tag -v v1",
      "git config edit",
      "git config user.name x",
      "git config --edit",
      "git remote update",
      "git cat-file --filters HEAD:a",
      "git branch feat*",
    ]);
    allows(posix, [
      "git --no-pager -C ../ab12 log -3 --stat",
      "git log -S foo -- src/a.ts",
      "git log --since='2 weeks ago' --author=me --format='%h %s' -n 20",
      "git log -p -U5 -M90% main..HEAD",
      "git diff --cached --name-only",
      "git diff -w HEAD~1 -- src test",
      "git show --stat HEAD",
      "git show HEAD:src/a.ts",
      "git blame -L 10,20 src/a.ts",
      "git rev-parse --abbrev-ref HEAD",
      "git merge-base --is-ancestor a b",
      "git for-each-ref --sort=-committerdate --format='%(refname)' refs/heads",
      "git status --short --branch",
      "git shortlog -sne HEAD",
      "git ls-files --others --exclude-standard",
      "git branch -vv",
      "git branch --merged main",
      "git tag --contains HEAD~3",
      "git config --list --show-origin",
      "git config --get-all remote.origin.fetch",
      "git describe --tags --always",
      "git cat-file -p HEAD:a.txt",
      "git worktree list --porcelain",
      "git stash show -p stash@{0}",
    ]);
  });

  it("reads gh's flags the way gh does", () => {
    refuses(posix, [
      "gh pr --body view merge 5 --squash",
      "gh --body view pr merge 5",
      "gh api repos/o/r/issues -ftitle=x",
      "gh api -iX PUT repos/o/r/pulls/5/merge",
      "gh api -X GET -X PUT repos/o/r/pulls/5/merge",
      "gh api -XPUT repos/o/r/pulls/5/merge",
      "gh api --method=PUT repos/o/r/pulls/5/merge",
      "gh api -Ftitle=x repos/o/r/issues",
      "gh api --input body.json repos/o/r/issues",
      "gh api -H 'X-HTTP-Method-Override: PUT' repos/o/r/issues/1/lock",
      "gh pr view 5 --web",
      "gh pr view 5 -w",
      "gh pr view 5 --no-such-flag",
      "gh pr checkout 5",
    ]);
    allows(posix, [
      "gh pr view 5 --comments",
      "gh pr view 5 --json title,body --jq .title",
      "gh pr list --state open -L 20 --search 'is:open draft:false'",
      "gh pr checks 5",
      "gh pr diff 5 --name-only",
      "gh run view 123 --log-failed",
      "gh run list --workflow ci.yml --limit 5",
      "gh issue view 7 -R o/r",
      "gh api -X GET repos/o/r/issues --paginate --jq '.[].title'",
      "gh api -H 'Accept: application/vnd.github+json' repos/o/r",
      "gh search code 'foo bar' --repo o/r --limit 5",
      "gh release list",
    ]);
  });

  it("refuses options that write, load or run a file in other programs", () => {
    refuses(posix, [
      "sed -l '1s/.*/evil/w /Users/me/.zshrc' p README.md",
      "sed --line-length 5 p README.md",
      "sed -n '1p\nw out.txt' README.md",
      "less --lesskey-src=docs/keys README.md",
      "less -k docs/keys.bin README.md",
      "less --lesskey-file=docs/keys README.md",
      "less --lesskey-content=x README.md",
      "more +!sh README.md",
      "tree -Inode_modules README.md",
      "find . -no-such-test",
      "uniq a.txt -c",
      "uniq src/*",
      "file -z a.gz",
      "file -S a",
      "date -s tomorrow",
      "diff -l a b",
      "sort --files0-from=x --outpu=y",
    ]);
    allows(posix, [
      "tree -L 2 -I node_modules --dirsfirst",
      "sort -t, -k2,2nr data.csv | uniq -c | sort -rn | head -20",
      "rg -n --hidden -g '!dist' -t ts -A3 TODO src",
      "rg --files | rg test",
      "fd -t f -e ts . src",
      "find . -type f -name '*.ts' -not -path './node_modules/*' -mtime -7 -size +10k",
      "file --mime-type -b a.png",
      "diff -u a.txt b.txt",
      "sed -E -n -e '1,5p' README.md",
      "jq -r '.scripts | keys[]' package.json",
      "tail -n +20 a.txt",
      "head -c 100 a.txt",
      "grep -rn --include='*.ts' TODO src",
    ]);
  });
});

describe("the project's checks", () => {
  it("runs only a tool the project names, with options it knows", () => {
    refuses(posix, [
      "npx -y @evil/eslint .",
      "npx @evil/eslint .",
      "npx owner/eslint .",
      "npx eslint@npm:evil .",
      "npx eslint@latest .",
      "npx --package=evil-pkg eslint .",
      "npx -p evil-pkg eslint .",
      "npx -c 'rm x'",
      "npx --yes eslint .",
      "bunx ./eslint .",
      "npm --script-shell=./x test",
      "npm test --script-shell=./x",
      "npm test --node-options=--require=./x",
      "pnpm -C ../other test",
      "pnpm tsc",
      "pnpm tsc --noEmit --outDir x",
      "pnpm exec rm x",
      "pnpm exec eslint --fix .",
      "pnpm run eslint -- --config x.js",
      "ruff check --fix-only .",
      "ruff check --add-noqa .",
      "ruff check --config x.toml .",
      "tsc --noEmit false",
      "tsc --noEmit --noEmit false",
      "tsc --noemit=false",
      "tsc --noEmit @args.txt",
      "npx tsc --noEmit --outDir /tmp/x",
      "go test -coverprofile=/home/me/.profile ./...",
      "go test -cpuprofile x ./...",
      "go test -trace=x ./...",
      "cargo test --config build.rustc-wrapper=./x",
      "cargo clippy --fix",
      "eslint --config ./x.js .",
      "eslint -c ./x.js .",
      "eslint *.ts",
      "vitest init browser",
      "vitest watch",
      "vitest --config ./x.ts",
      "jest --globalSetup ./x.js",
      "pytest -c x.ini",
      "pytest -o addopts=-pevil",
      "pytest @args.txt",
      "mypy --python-executable ./x src",
      "mypy --config-file x src",
      "dotnet test /p:Evil=1",
      "dotnet test --logger x",
      "mvn test -Dmaven.ext.class.path=x",
      "gradle test --init-script x",
      "eslint 'a&calc'",
      "node_modules/.bin/eslint .",
    ]);
    allows(posix, [
      "pnpm test",
      "pnpm test -- --run src/a.test.ts",
      "pnpm test src/a.test.ts -t 'my test name'",
      "pnpm --filter web test",
      "pnpm -r typecheck",
      "npm run lint --silent",
      "pnpm tsc --noEmit -p apps/web",
      "pnpm --filter web exec tsc --noEmit",
      "pnpm vitest run src/a.test.ts --maxWorkers=2",
      "npm test -- --testNamePattern=foo",
      "npx tsc --noEmit -p tsconfig.json --pretty false",
      "npx --no-install eslint src --max-warnings 0",
      "npx vitest run src/a.test.ts",
      "go test -run TestFoo -count=1 -v ./...",
      "cargo test --workspace --all-features -- --nocapture",
      "cargo clippy --all-targets -- -D warnings",
      "pytest -x -q -k 'foo and not bar' tests/test_a.py::test_b",
      "python -m pytest -q tests",
      "python -m mypy src",
      "ruff check src --select E,F --output-format concise",
      "biome ci . --max-diagnostics=50",
      "dotnet test --no-build --filter Name~Foo",
      "mvn -q test -Dtest=FooTest",
      "gradle test --tests com.x.FooTest",
    ]);
  });

  it("keeps checks away from roles that may only read", () => {
    expect(readOnlyCommandDenial("npx tsc --noEmit", { shell: "posix" })).toBeTruthy();
  });
});

describe("Claude's two shells", () => {
  it("are each read by their own rules", () => {
    const policy = new ClaudePolicy("read_only", { cwd: "/repo", extraRoots: [] });
    const find = String.raw`find . \( -name '*.ts' \) -print`;
    expect(policy.denial("Bash", { command: find })).toBeUndefined();
    expect(policy.denial("PowerShell", { command: find })).toMatch(/read-only/);
    policy.setAutonomy("auto");
    policy.setPlanning(true);
    expect(policy.denial("Bash", { command: find })).toBeUndefined();
    expect(policy.denial("PowerShell", { command: find })).toMatch(/Plan mode/);
  });
});

describe("the environment of an agent CLI", () => {
  it("keeps git out of a bare repository it only comes across", () => {
    const env = agentCliEnv({}, { PATH: "/bin", GIT_CONFIG_PARAMETERS: "'a.b=c'" });
    expect(env).toEqual({
      PATH: "/bin",
      GIT_CONFIG_PARAMETERS: "'a.b=c' 'safe.bareRepository=explicit'",
    });
    expect(agentCliEnv({}, env)).toEqual(env);
  });
});
