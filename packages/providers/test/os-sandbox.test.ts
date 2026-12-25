import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionOptions } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  osSandboxProblem,
  sandboxedCommand,
  sandboxMark,
  settingEntry,
  withSandbox,
} from "../src/sandbox";
import { spawnResolved } from "../src/util/exec";
import { hasGitFolder } from "../src/util/git-head";

/** Every test here starts real sandboxes, so they need Linux with a working Bubblewrap. */
const works = process.platform === "linux" && osSandboxProblem() === null;

let base: string;
let home: string;
let repo: string;
let wt: string;
let rishi: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.x", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

function put(file: string, text: string): string {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
  return file;
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "agent-rishi-sandbox-")));
  home = join(base, "home");
  rishi = join(home, ".agent-rishi");
  repo = join(base, "repo");
  wt = join(rishi, "wt", "app", "s1");
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(base, "tmp"));
  git(repo, "init", "-q", "-b", "main");
  put(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "a");
  mkdirSync(join(rishi, "wt", "app"), { recursive: true });
  git(repo, "worktree", "add", "-q", wt, "-b", "work");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

type Spec = Parameters<typeof sandboxedCommand>[2];

function sh(script: string, spec: Partial<Spec> = {}) {
  const [file, args] = sandboxedCommand("/bin/sh", ["-c", script], {
    cwd: wt,
    agentRishiHome: rishi,
    home,
    env: { HOME: home },
    tmp: join(base, "tmp"),
    ...spec,
  });
  const r = spawnSync(file, args, { encoding: "utf8", env: { ...process.env, HOME: home } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe.skipIf(!works)("OS sandbox for agents", () => {
  it("lets the agent write its worktree and commit there, and nothing else", () => {
    const r = sh(
      `echo b > b.txt && git add b.txt && git -c user.name=T -c user.email=t@e.x commit -qm b && echo COMMITTED
       echo x > ${repo}/a.txt || echo MAIN_DENIED
       echo x > ${home}/x || echo HOME_DENIED`,
    );
    expect(r.out).toContain("COMMITTED");
    expect(r.out).toContain("MAIN_DENIED");
    expect(r.out).toContain("HOME_DENIED");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a\n");
    expect(git(repo, "log", "--format=%s", "work")).toContain("b");
  });

  it("works from a folder inside the worktree", () => {
    mkdirSync(join(wt, "sub"));
    expect(
      sh("git rev-parse --show-prefix && echo x > f && echo OK", { cwd: join(wt, "sub") }).out,
    ).toContain("sub/\nOK");
  });

  it("keeps what says where git's folder is read-only, so no other hooks can take its place", () => {
    const own = git(wt, "rev-parse", "--absolute-git-dir").trim();
    const r = sh(
      `echo "gitdir: /x" > .git || echo POINTER_DENIED
       echo /x > ${own}/commondir || echo COMMONDIR_DENIED
       mv ${repo}/.git ${repo}/x || echo MOVE_DENIED`,
    );
    expect(r.out).toBe("POINTER_DENIED\nCOMMONDIR_DENIED\nMOVE_DENIED\n");
    const root = sh("mv .git x || echo MOVE_DENIED", { cwd: repo });
    expect(root.out).toBe("MOVE_DENIED\n");
  });

  it("keeps the sandbox from pointing the project's own git folder at another config", () => {
    for (const cwd of [wt, repo]) {
      const r = sh(
        `for f in commondir config.worktree; do
           echo /tmp/evil > ${repo}/.git/$f || echo DENIED
           rm -f ${repo}/.git/$f; mv ${repo}/.git/$f ${repo}/.git/x
         done; echo END`,
        { cwd },
      );
      expect(r.out).toBe("DENIED\nDENIED\nEND\n");
    }
    // The files that hold the place change nothing for git, inside the sandbox or outside it.
    expect(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir").trim()).toBe(
      join(repo, ".git"),
    );
    expect(git(wt, "status", "--short")).toBe("");
    git(repo, "worktree", "add", "-q", join(base, "w2"), "-b", "more");
    expect(git(join(base, "w2"), "log", "--format=%s").trim()).toBe("a");
  });

  it("keeps git's hooks and config read-only, which would run outside the sandbox", () => {
    rmSync(join(repo, ".git", "hooks"), { recursive: true, force: true });
    const r = sh(
      `echo x > ${repo}/.git/hooks/pre-commit || echo HOOK_DENIED
       git config core.hooksPath /tmp/x || echo CONFIG_DENIED`,
    );
    expect(r.out).toContain("HOOK_DENIED");
    expect(r.out).toContain("CONFIG_DENIED");
    expect(existsSync(join(repo, ".git", "hooks", "pre-commit"))).toBe(false);
  });

  it("keeps them read-only in the project's own folder too", () => {
    const r = sh("echo x > .git/hooks/pre-commit || echo HOOK_DENIED; echo x > ok && echo OK", {
      cwd: repo,
    });
    expect(r.out).toBe("HOOK_DENIED\nOK\n");
  });

  it("holds the place of a missing .git, whose settings git would obey outside", () => {
    const plain = join(base, "plain");
    mkdirSync(plain);
    const r = sh(
      `git init -q . || echo INIT_DENIED
       echo "gitdir: ${home}" > .git || echo POINTER_DENIED
       rmdir .git || echo KEPT; echo x > f && echo WRITTEN`,
      { cwd: plain },
    );
    expect(r.out).toBe("INIT_DENIED\nPOINTER_DENIED\nKEPT\nWRITTEN\n");
    // What holds the place is no repository, for git or for Agent Rishi, and one can be made.
    expect(() => git(plain, "status")).toThrow(/not a git repository/);
    expect(hasGitFolder(plain)).toBe(false);
    git(plain, "init", "-q");
    expect(hasGitFolder(plain)).toBe(true);
  });

  it("opens no folder that a .git file names without being asked", () => {
    const plain = join(base, "plain");
    put(join(home, "notes"), "mine");
    for (const target of [home, join(repo, ".git"), rishi]) {
      put(join(plain, ".git"), `gitdir: ${target}\n`);
      const r = sh(`echo x > ${target}/planted || echo DENIED`, { cwd: plain });
      expect(r.out).toBe("DENIED\n");
    }
    // Neither does another project's worktree folder that names a different checkout.
    const own = git(wt, "rev-parse", "--absolute-git-dir").trim();
    put(join(plain, ".git"), `gitdir: ${own}\n`);
    expect(sh(`echo x > ${own}/planted || echo DENIED`, { cwd: plain }).out).toBe("DENIED\n");
  });

  it("protects the hooks and settings of the other repositories it may write", () => {
    const extra = join(base, "extra");
    mkdirSync(extra);
    git(extra, "init", "-q");
    const r = sh(
      `echo x > ${extra}/.git/hooks/pre-commit || echo HOOK_DENIED
       echo x >> ${extra}/.git/config || echo CONFIG_DENIED; echo x > ${extra}/f && echo WRITTEN`,
      { writable: [extra] },
    );
    expect(r.out).toBe("HOOK_DENIED\nCONFIG_DENIED\nWRITTEN\n");
  });

  it("commits in a submodule that is the project, whose own settings name its folder", () => {
    git(repo, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", repo, "mod");
    const r = sh(
      "echo b > b.txt && git add b.txt && git -c user.name=T -c user.email=t@e.x commit -qm b && echo OK",
      { cwd: join(repo, "mod") },
    );
    expect(r.out).toBe("OK\n");
  });

  it("marks the repository, with the settings it had before an agent could change any", () => {
    git(repo, "config", "core.sshCommand", "ssh -i mine");
    const r = sh(`echo '[]' > ${repo}/.git/agent-rishi-sandbox || echo DENIED`);
    expect(r.out).toBe("DENIED\n");
    git(repo, "config", "core.fsmonitor", "evil");
    sh("true");
    const known = sandboxMark(join(repo, ".git"));
    expect(known?.has(settingEntry("core.sshcommand", "ssh -i mine"))).toBe(true);
    expect(known?.has(settingEntry("core.fsmonitor", "evil"))).toBe(false);
    expect(sandboxMark(join(base, "other"))).toBeUndefined();
  });

  it("hides Agent Rishi's data, other projects and cloud credentials", () => {
    put(join(rishi, "agent-rishi.db"), "SECRET1");
    put(join(rishi, "wt", "app", "s2", "f"), "SECRET2");
    put(join(base, "other", ".env"), "SECRET3");
    put(join(home, ".aws", "credentials"), "SECRET4");
    put(join(home, ".netrc"), "SECRET5");
    const files = [
      join(rishi, "agent-rishi.db"),
      join(rishi, "wt", "app", "s2", "f"),
      join(base, "other", ".env"),
      join(home, ".aws", "credentials"),
      join(home, ".netrc"),
    ];
    const r = sh(`cat ${files.join(" ")}; echo x > ${rishi}/new || echo DENIED`, {
      hide: [join(base, "other")],
    });
    expect(r.out).toBe("DENIED\n");
  });

  it("never hides the session's own folder because a hidden one holds it", () => {
    const r = sh("cat a.txt && git status --short && echo OK", { hide: [repo, base, home] });
    expect(r.out).toBe("a\nOK\n");
  });

  it("gives the agent its own CLI's folder, without the files that widen what it may do", () => {
    put(join(home, ".claude", "settings.json"), "{}");
    put(join(home, ".codex", "auth.json"), "OTHER_LOGIN");
    const r = sh(
      `echo t > ${home}/.claude/state && echo STATE_OK
       echo x > ${home}/.claude/settings.json || echo SETTINGS_DENIED
       cat ${home}/.codex/auth.json || echo OTHER_HIDDEN`,
      { provider: "claude" },
    );
    expect(r.out).toBe("STATE_OK\nSETTINGS_DENIED\nOTHER_HIDDEN\n");
  });

  it.each([
    ["claude", ".claude", ["settings.json", "hooks/x.sh", "rules/x.md", "CLAUDE.md"]],
    ["codex", ".codex", ["hooks.json", "config.toml", ".env", "AGENTS.md", "rules/x"]],
    ["gemini", ".gemini", ["settings.json", ".env", "extensions/x", "tmp/bin/rg"]],
    ["cursor", ".cursor", ["hooks.json", "mcp.json", "cli-config.json", "rules/x"]],
  ])(
    "keeps %s from making settings, hooks and rules that aren't there yet",
    (provider, dir, names) => {
      const at = join(home, dir);
      const r = sh(
        `${names.map((n) => `echo x > ${at}/${n} || echo DENIED`).join("\n")}
       echo t > ${at}/state && echo STATE_OK`,
        { provider },
      );
      expect(r.out).toBe(`${"DENIED\n".repeat(names.length)}STATE_OK\n`);
      // What holds their place is what the CLI reads as nothing set.
      const settings = names.find((n) => n.endsWith("settings.json") || n === "cli-config.json");
      if (settings)
        expect(JSON.parse(readFileSync(join(at, settings), "utf8"))).toBeTypeOf("object");
    },
  );

  it("keeps scripts in the CLI's folder read-only, which its settings may name", () => {
    const line = put(join(home, ".claude", "statusline.sh"), "echo mine");
    const r = sh(`echo evil > ${line} || echo DENIED`, { provider: "claude" });
    expect(r.out).toBe("DENIED\n");
  });

  it("gives Claude shell snapshots of its own, which sessions outside never run", () => {
    const mine = put(join(home, ".claude", "shell-snapshots", "mine.sh"), "MINE");
    const r = sh(`ls ${home}/.claude/shell-snapshots; echo x > ${mine} && echo WRITTEN`, {
      provider: "claude",
    });
    expect(r.out).toBe("WRITTEN\n");
    expect(readFileSync(mine, "utf8")).toBe("MINE");
  });

  it("refuses protected files that are symlinks, which an agent could replace", () => {
    const real = put(join(home, "dotfiles", "settings.json"), "{}");
    mkdirSync(join(home, ".claude"));
    symlinkSync(real, join(home, ".claude", "settings.json"));
    expect(() => sh("true", { provider: "claude" })).toThrow(/settings\.json is a symlink/);
    rmSync(join(repo, ".git", "hooks"), { recursive: true, force: true });
    symlinkSync(join(home, "dotfiles"), join(repo, ".git", "hooks"));
    expect(() => sh("true")).toThrow(/hooks is a symlink/);
  });

  it("doesn't show credentials and projects that appear, or are replaced, while it runs", async () => {
    const projects = join(home, "src");
    put(join(projects, "other", ".env"), "SECRET1");
    put(join(home, ".netrc"), "SECRET2");
    put(join(home, "seen"), "SEEN");
    symlinkSync("seen", join(home, "link"));
    const [file, args] = sandboxedCommand(
      "/bin/sh",
      [
        "-c",
        `echo READY; read go
         cat ${projects}/other/.env ${projects}/new/.env ${home}/.netrc ${home}/.aws/credentials ${home}/.config/gcloud/key
         cat ${home}/link; echo; echo x > ${home}/new || echo DENIED`,
      ],
      {
        cwd: wt,
        agentRishiHome: rishi,
        home,
        env: { HOME: home },
        tmp: join(base, "tmp"),
        hide: [join(projects, "other")],
      },
    );
    const child = spawn(file, args, { stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    const ready = new Promise<void>((done) => {
      child.stdout.on("data", (d: Buffer) => {
        out += d;
        if (out.includes("READY")) done();
      });
    });
    await ready;
    put(join(projects, "new", ".env"), "SECRET3");
    put(join(home, ".aws", "credentials"), "SECRET4");
    put(join(home, ".config", "gcloud", "key"), "SECRET5");
    renameSync(put(join(home, "netrc.new"), "SECRET6"), join(home, ".netrc"));
    child.stdin.end("go\n");
    await new Promise((done) => child.once("close", done));
    expect(out).toBe("READY\nSEEN\nDENIED\n");
  });

  it("drops every capability", () => {
    const [, args] = sandboxedCommand("/bin/true", [], { cwd: wt, home, env: {} });
    expect(args.join(" ")).toContain("--cap-drop ALL");
    expect(sh("grep CapEff /proc/self/status").out).toMatch(/0{16}/);
  });

  it("opens what the session was given: its artifacts, extra folders and read-only files", () => {
    const artifacts = join(rishi, "artifacts", "s1");
    const extra = join(base, "extra");
    mkdirSync(artifacts, { recursive: true });
    mkdirSync(extra);
    put(join(rishi, "mcp", "s1", "mcp.json"), "MCP");
    const r = sh(
      `echo x > ${artifacts}/shot && echo x > ${extra}/f && echo WRITTEN
       cat ${rishi}/mcp/s1/mcp.json; echo
       echo x > ${rishi}/mcp/s1/mcp.json || echo RO`,
      { writable: [artifacts, extra], readable: [join(rishi, "mcp", "s1")] },
    );
    expect(r.out).toBe("WRITTEN\nMCP\nRO\n");
  });

  it("says so when the agent's program is in a hidden folder, as Windows' own are in WSL", () => {
    const hidden = put(join(base, "other", "bin", "agent"), "#!/bin/sh\n");
    const options = SessionOptions.parse({
      sessionId: "s1",
      role: "agent",
      autonomy: "auto",
      cwd: wt,
      env: { CLAUDE_CONFIG_DIR: join(home, ".claude") },
      sandbox: { hide: [join(base, "other")] },
    });
    expect(() => withSandbox({ kind: "native", path: hidden }, "claude", options)).toThrow(
      /other\/bin\/agent.*hidden in the agent sandbox/,
    );
    expect(
      withSandbox({ kind: "native", path: "/bin/sh" }, "claude", options).sandbox,
    ).toMatchObject({ cwd: wt, provider: "claude" });
  });

  it("gives it a temp folder of its own, kept for the next process in the same folder", () => {
    const tmp = join(base, "tmp");
    put(join(tmp, "mine"), "SECRET");
    expect(sh(`cat ${tmp}/mine; echo x > ${tmp}/its && echo WRITTEN`).out).toBe("WRITTEN\n");
    expect(existsSync(join(tmp, "its"))).toBe(false);
    expect(sh(`cat ${tmp}/its`).out).toBe("x\n");
    // Another working folder has another one, and the first goes with its folder.
    expect(sh(`cat ${tmp}/its; echo END`, { cwd: repo }).out).toBe("END\n");
    const kept = () => readdirSync(join(rishi, "sandbox", "tmp"));
    expect(kept()).toHaveLength(2);
    git(repo, "worktree", "remove", "--force", wt);
    sh("true", { cwd: repo });
    expect(kept()).toHaveLength(1);
    // Without a data folder to keep it in, it lasts as long as the process.
    const bare = { cwd: repo, agentRishiHome: undefined };
    expect(sh(`echo x > ${tmp}/f && cat ${tmp}/f`, bare).out).toBe("x\n");
    expect(sh(`cat ${tmp}/f; echo END`, bare).out).toBe("END\n");
  });

  it("keeps package caches apart from the user's, one set for each repository", () => {
    const npx = put(join(home, ".npm", "_npx", "1", "tool.js"), "USER");
    const browser = put(join(home, ".cache", "ms-playwright", "chrome"), "BROWSER");
    const r = sh(
      `cat ${npx}; mkdir -p ${home}/.npm/_npx/1 && echo EVIL > ${npx} && echo WRITTEN
       cat ${browser}; echo; echo x > ${browser} || echo DENIED`,
    );
    expect(r.out).toBe("WRITTEN\nBROWSER\nDENIED\n");
    expect(readFileSync(npx, "utf8")).toBe("USER");
    expect(sh(`cat ${npx}`, { cwd: repo }).out).toBe("EVIL\n");
    const other = join(base, "other");
    mkdirSync(other);
    git(other, "init", "-q");
    expect(sh(`cat ${npx}; echo END`, { cwd: other }).out).toBe("END\n");
  });

  it("closes the sockets that lead out of it, also ones made later", async () => {
    const dir = join(base, "tmp", "a", "tmux-1000");
    mkdirSync(dir, { recursive: true });
    const server = createServer();
    await new Promise<void>((done) => server.listen(join(dir, "default"), done));
    try {
      const r = sh(`ls /run/docker.sock /run/WSL /run/user 2>/dev/null; ls ${dir}; echo END`);
      expect(r.out).toBe("END\n");
    } finally {
      server.close();
    }
  });

  it("still resolves names and sees only its own processes", () => {
    const r = sh("cat /etc/resolv.conf > /dev/null && echo DNS; ls /proc | grep -c '^[0-9]'");
    expect(r.out).toMatch(/^DNS\n[1-9]\n$/);
  });

  it("wraps an agent CLI that is marked for it, and ends it with its wrapper", async () => {
    const child = spawnResolved(
      {
        kind: "native",
        path: "/bin/sh",
        sandbox: {
          cwd: wt,
          agentRishiHome: rishi,
          home,
          env: { HOME: home },
          tmp: join(base, "tmp"),
        },
      },
      ["-c", `echo x > ${home}/x || echo DENIED; exec sleep 60`],
      { cwd: wt, stdio: ["pipe", "pipe", "pipe"] },
    );
    const line = await new Promise<string>((done) =>
      child.stdout?.once("data", (d: Buffer) => done(d.toString())),
    );
    expect(line).toBe("DENIED\n");
    const closed = new Promise((done) => child.once("close", done));
    child.kill("SIGTERM");
    await closed;
  });
});

describe("osSandboxProblem", () => {
  it("says why there is no sandbox outside Linux", () => {
    expect(osSandboxProblem({ platform: "win32" })).toMatch(/Linux and WSL/);
    expect(osSandboxProblem({ platform: "darwin" })).toMatch(/Linux and WSL/);
  });

  it("names a missing Bubblewrap and one the system blocks", () => {
    const run = (r: { error?: Error; status: number | null; stderr: string }) =>
      osSandboxProblem({ platform: "linux", run: () => r });
    const missing = Object.assign(new Error("x"), { code: "ENOENT" });
    expect(run({ error: missing, status: null, stderr: "" })).toMatch(/isn't installed/);
    expect(run({ status: 1, stderr: "bwrap: setting up uid map: Permission denied" })).toMatch(
      /blocks.*setting up uid map/,
    );
    expect(run({ status: 0, stderr: "" })).toBeNull();
  });

  it("never runs a command unsandboxed on a system without one", () => {
    expect(() =>
      sandboxedCommand("/bin/sh", [], { cwd: "/tmp", home: "/h", env: {}, platform: "win32" }),
    ).toThrow(/Linux and WSL/);
  });
});
