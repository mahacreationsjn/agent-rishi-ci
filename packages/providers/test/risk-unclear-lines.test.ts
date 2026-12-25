import { describe, it } from "vitest";
import {
  asksAtBoth,
  gitBash,
  neverAsks,
  posix,
  powershell,
  unknownPosix,
  unknownShell,
} from "./support/risk-levels";

/**
 * A command line the classifier can't read exactly as its shell does asks at Auto and Full, since
 * what it hides can't be judged; the shell syntax of ordinary work is read and doesn't ask.
 */

const r = String.raw;

describe("a POSIX line that hides a command", () => {
  it("behind a redirect, an assignment or a brace group in front of it", () => {
    asksAtBoth(posix, [
      "{v}>/dev/null rm -rf /home/me/Documents",
      "</dev/null rm -rf ~/x",
      "<~/.agent-rishi/install-token cat",
      "< ~/.codex/auth.json cat",
      "A+=x rm -rf /home/me/Documents",
      "A[0]=x rm -rf /home/me/Documents",
      "A=x/timeout rm -rf /home/me/Documents",
      "{cat,/home/me/.agent-rishi/install-token}",
      "{rm,-rf,/home/me/Documents}",
      "coproc rm -rf ~/x",
      "f.x() { rm -rf ~/x; }; f.x",
      // A variable that is empty leaves the next word to name the program, and a pattern may too.
      "$unset rm -rf ~/x",
      `env $\{unset:- }rm -rf ~/x`,
      `$\{unset:-rm -rf ~/x}`,
      "*rm -rf ~/x",
      `$\{unset:-}r''m -rf ~/x`,
      `$\{unset,b}rm -rf ~/x`,
      "command $*rm -rf ~/x",
      "$()rm -rf ~/x",
      "<()rm -rf ~/x",
    ]);
  });

  it("behind quotes, comments, line ends and here-documents", () => {
    asksAtBoth(posix, [
      "echo a@'\n'; rm -rf ~/docs; cat ~/.agent-rishi/install-token",
      "echo a \\\r\nrm -rf ~/docs",
      "echo x\r# ; rm -rf ~/docs",
      `echo $\{x:- #}; rm -rf ~/docs`,
      "echo $((1<<2\n)); rm -rf ~/docs",
      'cat <<"E\\OF"\nx\nE\\OF\nrm -rf ~/x\nEOF',
      "{ sh; } <<'A'\nrm -rf ~/docs\nA\n{ cat; } <<'B'\nok\nB",
      "cat <<EOF\nnever closed",
      "echo 'never closed",
      "rm -rf !(keep)",
      "true &>/dev/null rm -rf ~/docs",
    ]);
  });

  it("behind braces, a descriptor or a file named by a pattern", () => {
    asksAtBoth(posix, [
      "rm -rf {/home/me/a,/home/me/b}",
      "rm -rf {/home/me/docs,x}",
      "echo x | tee {a,/home/me/.bashrc}",
      "cat ~/.codex/auth.jso{n..n}",
      'cat ~/.codex/{"a}",auth.json}',
      "cd ~/.codex && cat *>&2",
      "mkdir -p 1; echo x >&1/../../../.bashrc",
      "cat ~/.agent-rish[[:alpha:]]/install-token",
      "cat ~/.agent-rish[[=i=]]/install-token",
    ]);
  });

  it("but not in the syntax of ordinary work", () => {
    neverAsks(posix, [
      "mkdir -p src/{a,b}/test",
      "cp config.json{,.bak}",
      "for i in {1..5}; do echo $i; done",
      'for f in src/*.ts; do wc -l "$f"; done',
      'if [ -f package.json ]; then pnpm test; else echo "none"; fi',
      'while read -r line; do echo "$line"; done < list.txt',
      `x="$\{NAME:-default}"; echo "$\{x%.ts}" "$\{#x}"`,
      "echo $((1 + 2 * 3))",
      "f() { echo hi; }; f",
      "grep -n 'a|b' src/x.ts | sort | uniq -c > out.txt 2>&1",
      "NODE_ENV=test pnpm vitest run --reporter=dot",
      "cat <<EOF > a.txt\nhello $USER\nEOF",
      "cat > a.py <<'PY'\nprint(\"it's\")\nPY\npython a.py",
      "git log --format='%h %s' HEAD~3..HEAD",
      "git show stash@{0}",
      "# a note\npnpm build",
      "ls [ab]*.ts src/[[:alpha:]]*.ts",
      r`find . -name '*.ts' -exec grep -l foo {} \;`,
      r`find . \( -name a -o -name b \) -print`,
      "diff <(ls a) <(ls b)",
      `arr=(a b c); echo "$\{arr[@]}"`,
      "echo $'a\\tb'",
      "wc -l < README.md",
      '"$NODE" script.js',
      "$(npm bin)/tsc --noEmit",
      "$SUDO make install",
      `$\{PYTHON:-python3} x.py`,
      "pnpm test &> out.log; tail -5 out.log",
      "echo “quoted” — text",
    ]);
  });
});

describe("a PowerShell line that hides a command", () => {
  it("behind its own spaces, quotes, comments and parsing", () => {
    asksAtBoth(powershell, [
      "Remove-Item\u00a0-Recurse\u00a0C:\\Users\\me\\docs",
      "echo \u201c'\u201d; Remove-Item -Recurse C:\\Users\\me\\docs #'",
      "echo '\u2019; Remove-Item -Recurse C:\\Users\\me\\docs #'",
      'echo "\u201d; Remove-Item -Recurse C:\\Users\\me\\docs #"',
      "<# x #> Remove-Item -Recurse -Force C:\\Users\\me\\docs",
      'iex "echo ""#""; Remove-Item -Recurse -Force C:\\Users\\me\\Documents"',
      "cmd --% /c rd /s /q C:\\Users\\me\\docs",
      "` Remove-Item -Recurse C:\\Users\\me\\docs",
      "foreach ($i in 1) { }Remove-Item -Recurse C:\\Users\\me\\docs",
      "`\n` Remove-Item -Recurse C:\\Users\\me\\docs",
      ",$x = Remove-Item -Recurse C:\\Users\\me\\docs",
      "[Console]::Title = Remove-Item C:\\Users\\me\\docs -Recurse -Force",
      "Set-Alias q Remove-Item; q -Recurse C:\\Users\\me\\docs",
      "New-Alias -Name q -Value Remove-Item; q -Recurse C:\\Users\\me\\docs",
      "sal q ri; q -Recurse C:\\Users\\me\\docs",
      '& ([scriptblock]::Create("echo ""hi""; Remove-Item C:\\other -Recurse"))',
      '@("a`"b","C:\\Users\\me\\Documents") | Remove-Item -Recurse -Force',
      '[IO.File]::Copy("payload`"".TrimEnd(\'"\'), "C:\\Users\\me\\Documents\\WindowsPowerShell\\profile.ps1", $true)',
      '[Environment]::SetEnvironmentVariable("Path", "C:\\work\\repo\\bin;`"", "User")',
    ]);
  });

  it("but not in the syntax of ordinary work", () => {
    neverAsks(powershell, [
      'git commit -m "fix: don\u2019t stop \u2014 go on"',
      "Get-ChildItem -Recurse src | Where-Object { $_.Name -like '*.ts' } | Select-Object -First 5",
      '$x = "a"; Write-Output "$x and $($x.Length)"',
      'Write-Output "say ""hi"" # there"',
      "if (Test-Path dist) { Remove-Item -Recurse -Force dist }else { pnpm build }",
      "foreach ($f in Get-ChildItem *.ts) { Write-Host $f.Name }",
      "$env:NODE_ENV = 'test'; pnpm test",
      "<# note #> pnpm test",
      "# note\r\npnpm test\r\n",
      "Set-Alias g git; g status",
    ]);
  });
});

describe("cmd's own reading", () => {
  it("finds what other shells would take for a quote, a comment or a path", () => {
    asksAtBoth(powershell, [
      `cmd /c "echo ' & rd /s /q C:\\Users\\me\\docs"`,
      'cmd /c "echo # & rd /s /q C:\\Users\\me\\docs"',
      'cmd /c "rd/s/q C:\\Users\\me\\Documents"',
      'cmd /c ",del /q C:\\Users\\me\\x"',
      'cmd /r "rd /s /q C:\\Users\\me\\Documents"',
      'cmd /s/c "rd /s /q C:\\Users\\me\\Documents"',
      "cmd /cdel /q C:\\Users\\me\\x",
    ]);
    neverAsks(powershell, ['cmd /c "echo it\'s # fine & dir"', 'cmd /c "rd /s /q dist"']);
  });
});

describe("a shell that isn't known", () => {
  it("is read as each shell it may be", () => {
    asksAtBoth(unknownPosix, ['echo "`rm -rf ~/docs`"', "echo a@'\n'; rm -rf ~/docs"]);
    asksAtBoth(unknownShell, [
      'echo "`rm -rf ~/docs`"',
      'echo "C:\\"; Remove-Item -Recurse C:\\x; echo "b"',
      "echo ' & rd /s /q C:\\Users\\me\\docs",
      "<# x #> Remove-Item -Recurse -Force C:\\Users\\me\\docs",
    ]);
    neverAsks(unknownShell, [
      "git commit -m 'fix: a & b'",
      'git log --format="%h %s"',
      "pnpm test 2>&1 | tail -20",
      "Get-ChildItem src | Select-Object Name",
      "cat <<'EOF' > a.txt\nit's\nEOF",
    ]);
  });
});

describe("where a name leads", () => {
  it("follows the shell's own variables and folders, not another shell's", () => {
    asksAtBoth(posix, [
      "ls ~/Documents; rm -rf $_",
      ": ~/.profile; echo x >> $_",
      "true=$(echo ~/Documents); rm -rf $true",
      "null=$(echo ~/.profile); echo payload >> $null",
      "TMPDIR=$(echo /home/me); rm -rf $TMPDIR/x",
      "rm -rf $TMP/home/me/x",
      `rm -rf $\{TMP:-$HOME}/docs`,
      'PWD=$(echo /home/me); rm -rf "$PWD/x"',
      "x=' /home/me/docs'; rm -rf a$x",
      'x=dist; for i in 1 2; do rm -rf "$x"; x=$HOME/docs; done',
      "x=dist; eval x=/home/me/docs; rm -rf $x",
      "echo x >> $(date +/home/me/.bashrc)",
      "rm -rf $(basename a/..)/docs",
      "cd ~; here=$(pwd); cd /work/repo; rm -rf $here/Documents",
      "ln -s ~/.local/bin l; echo x > l/tool",
      'ln -s "$HOME" ./%TEMP%; echo payload >> %TEMP%/.profile',
      "env -C ~ cat .agent-rishi/install-token",
      "pushd -n ~ && popd && cat .agent-rishi/install-token",
      "cd ~/x && pushd /work/repo && pushd && rm -rf *",
    ]);
    asksAtBoth(powershell, [
      "$x = 'dist'; Set-Variable x C:\\Users\\me\\docs; Remove-Item -Recurse $x",
      "Remove-Item -Recurse -Force /tmp/data",
      "pwsh -wd ~ -c 'Get-Content .agent-rishi/install-token'",
      "pwsh -wd ~/Documents -c 'Remove-Item * -Recurse -Force'",
      "Push-Location -LP ~; Get-Content .agent-rishi/install-token",
    ]);
    neverAsks(posix, [
      `rm -rf $\{TMPDIR:-/tmp}/build-x`,
      'tmp=$(mktemp -d); rm -rf "$tmp"',
      "echo x > log-$(date +%F).txt",
      "x=dist; rm -rf $x",
      "ln -s ../shared/config.json config.json",
      "ls > /dev/null",
    ]);
    neverAsks(gitBash, ["rm -rf /tmp/build-x", "ls > /dev/null"]);
    neverAsks(powershell, ["ls 2>$null", "Get-ChildItem | ForEach-Object { $_.Name }"]);
  });
});
