import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import { runTool } from "../src/services/exec";
import { InboxService } from "../src/services/inbox-service";
import {
  batchContainsLfsPointer,
  checkPathCollisions,
} from "../src/services/projects/folder-sync-diff";
import {
  buildFolderGitCommand,
  buildWslExecCommand,
  canonicalFolderKey,
  FOLDER_GIT_ENV_ARGS,
  type FolderTarget,
  isPathInsideFolder,
  normalizeFolderTarget,
  parseWslUncPath,
} from "../src/services/projects/folder-sync-exec";
import {
  matchesProjectRepository,
  verifyFolderRepository,
} from "../src/services/projects/folder-sync-inspect";
import { syncCheckoutFolder } from "../src/services/projects/folder-sync-run";
import { FolderSyncService } from "../src/services/projects/folder-sync-service";
import { ProjectService } from "../src/services/projects/project-service";

function detectDefaultWslDistro(): string | null {
  if (process.platform !== "win32") return null;
  try {
    const out = execFileSync("wsl.exe", ["--list", "--quiet"], {
      encoding: "utf8",
      timeout: 5_000,
    }).replaceAll("\0", "");
    const first = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (!first) return null;
    // Confirm git exists inside that distro.
    execFileSync("wsl.exe", ["-d", first, "--exec", "git", "--version"], {
      encoding: "utf8",
      timeout: 10_000,
    });
    return first;
  } catch {
    return null;
  }
}

const wslDistro = detectDefaultWslDistro();

function wslExec(distro: string, args: string[], input?: string): string {
  return execFileSync("wsl.exe", ["-d", distro, "--exec", ...args], {
    encoding: "utf8",
    input,
    timeout: 30_000,
  }).trim();
}

describe("folder-sync WSL command & safety rules (#167)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop() as string, { recursive: true, force: true });
    }
  });

  it("uses wsl.exe --exec (never --) and forwards env inside WSL", () => {
    const folder: FolderTarget = {
      kind: "wsl",
      path: "/home/dev/my repo",
      wslDistro: "Ubuntu",
      wslUser: "dev",
    };
    const built = buildFolderGitCommand(folder, ["ls-files", "--others", "--ignored", "-z"], {
      platform: "win32",
      readOnly: true,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.value.command).toBe("wsl.exe");
    expect(built.value.args).toContain("--exec");
    expect(built.value.args).not.toContain("--");
    const execIdx = built.value.args.indexOf("--exec");
    expect(built.value.args[execIdx + 1]).toBe("env");
    for (const pair of FOLDER_GIT_ENV_ARGS) {
      expect(built.value.args).toContain(pair);
    }
    expect(built.value.args).toContain("GIT_LITERAL_PATHSPECS=1");
    expect(built.value.args.join(" ")).not.toContain("safe.directory");
    expect(built.value.args.join(" ")).not.toContain("core.fileMode");

    const util = buildWslExecCommand(folder, ["tee", "/tmp/x/alternates"], { platform: "win32" });
    expect(util.ok).toBe(true);
    if (util.ok) {
      expect(util.value.args).toContain("--exec");
      expect(util.value.args).not.toContain("--");
    }
  });

  it("never passes commit paths as arguments during collision checks", async () => {
    const calls: string[][] = [];
    const fakeExec = async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      return {
        code: 0,
        stdout: "",
        stderr: "",
        notFound: false,
        timedOut: false,
        path: cmd,
      };
    };
    const special = "$(echo nope) 'a b'.txt";
    await checkPathCollisions(
      fakeExec,
      { kind: "wsl", path: "/home/dev/repo", wslDistro: "Ubuntu", wslUser: null },
      "deadbeef",
      [],
      [special],
      { platform: "win32" },
    );
    expect(calls.length).toBeGreaterThan(0);
    for (const argv of calls) {
      expect(argv).toContain("--exec");
      expect(argv).not.toContain("--");
      expect(argv.join(" ")).not.toContain(special);
    }
  });

  it("parses WSL UNC paths and matches them for folder identity and in_use", () => {
    expect(parseWslUncPath("\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo")).toEqual({
      distro: "Ubuntu",
      linuxPath: "/home/dev/repo",
    });
    expect(parseWslUncPath("\\\\wsl$\\Ubuntu\\home\\dev\\repo\\")).toEqual({
      distro: "Ubuntu",
      linuxPath: "/home/dev/repo",
    });
    expect(parseWslUncPath("C:\\Code\\repo")).toBeNull();

    const normalized = normalizeFolderTarget(
      {
        kind: "local",
        path: "\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo",
        wslDistro: null,
        wslUser: null,
      },
      "win32",
    );
    expect(normalized).toEqual({
      kind: "wsl",
      path: "/home/dev/repo",
      wslDistro: "Ubuntu",
      wslUser: null,
    });

    const wslFolder: FolderTarget = {
      kind: "wsl",
      path: "/home/dev/repo",
      wslDistro: "Ubuntu",
      wslUser: null,
    };
    expect(canonicalFolderKey(wslFolder, "win32")).toBe(
      canonicalFolderKey(
        {
          kind: "local",
          path: "\\\\wsl$\\ubuntu\\home\\dev\\repo",
          wslDistro: null,
          wslUser: null,
        },
        "win32",
      ),
    );
    expect(
      isPathInsideFolder(wslFolder, "\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo\\sub", "win32"),
    ).toBe(true);
    expect(isPathInsideFolder(wslFolder, "\\\\wsl$\\Debian\\home\\dev\\repo", "win32")).toBe(false);
    expect(isPathInsideFolder(wslFolder, "/home/dev/repo/pkg", "win32")).toBe(true);
  });

  it("refuses any repository when the project folder has no origin or is missing", async () => {
    const base = mkdtempSync(join(tmpdir(), "ar-fsync-noorigin-"));
    dirs.push(base);
    const repoA = join(base, "repo-a");
    const repoB = join(base, "repo-b");
    const originB = join(base, "origin-b.git");
    execFileSync("git", ["init", "--initial-branch=main", repoA]);
    execFileSync("git", ["init", "--bare", "--initial-branch=main", originB]);
    execFileSync("git", ["clone", originB, repoB]);

    expect(
      matchesProjectRepository({ github: null, primaryOriginUrl: null }, "https://example.com/x"),
    ).toBe(false);

    const check = await verifyFolderRepository(
      runTool,
      { kind: "local", path: repoB, wslDistro: null, wslUser: null },
      { github: null, primaryOriginUrl: null },
    );
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toBe("no_origin");

    const opened = openDatabase(join(base, "test.sqlite"));
    const store = new EventStore(opened.db);
    const inbox = new InboxService(opened.db, store, () => async () => {});
    const projects = new ProjectService({
      db: opened.db,
      store,
      exec: runTool,
      projectsDir: join(base, "projects"),
    });
    const sync = new FolderSyncService({ db: opened.db, store, projects, inbox, exec: runTool });
    const { project } = await projects.create({ source: { type: "local", path: repoA } });
    await expect(
      sync.addFolder(project.id, { kind: "local", path: repoB }),
    ).rejects.toMatchObject({ code: "no_origin" });
    opened.close();
  });

  it("detects LFS pointers in batched cat-file stdout buffers", () => {
    const pointer = Buffer.from(
      "version https://git-lfs.github.com/spec/v1\noid sha256:0000\nsize 10\n",
      "utf8",
    );
    const normal = Buffer.from("hello world\n", "utf8");
    const batch = Buffer.concat([
      Buffer.from(`aaa blob ${normal.length}\n`),
      normal,
      Buffer.from("\n"),
      Buffer.from(`bbb blob ${pointer.length}\n`),
      pointer,
      Buffer.from("\n"),
    ]);
    expect(batchContainsLfsPointer(batch)).toBe(true);
    expect(
      batchContainsLfsPointer(
        Buffer.concat([Buffer.from(`aaa blob ${normal.length}\n`), normal, Buffer.from("\n")]),
      ),
    ).toBe(false);
  });

  it.skipIf(!wslDistro)(
    "fast-forwards a real WSL repository including special filenames without running a shell",
    async () => {
      const distro = wslDistro as string;
      const root = wslExec(distro, ["mktemp", "-d", "/tmp/ar-fsync-wsl-XXXXXX"]);
      const origin = `${root}/origin.git`;
      const pusher = `${root}/pusher`;
      const work = `${root}/work`;
      const markerName = "ar-fsync-marker-must-not-exist";
      const trickyName = `$(touch ${markerName}) 'a b'.txt`;

      try {
        wslExec(distro, ["git", "init", "--bare", "--initial-branch=main", origin]);
        wslExec(distro, ["git", "clone", origin, pusher]);
        wslExec(distro, ["git", "-C", pusher, "config", "user.name", "Test"]);
        wslExec(distro, ["git", "-C", pusher, "config", "user.email", "test@example.com"]);
        wslExec(distro, ["tee", `${pusher}/README.md`], "hello\n");
        wslExec(distro, ["git", "-C", pusher, "add", "README.md"]);
        wslExec(distro, ["git", "-C", pusher, "commit", "-m", "init"]);
        wslExec(distro, ["git", "-C", pusher, "push", "-u", "origin", "main"]);
        wslExec(distro, ["git", "clone", origin, work]);

        // Commit a file with $, parentheses, quotes and spaces in its name.
        wslExec(distro, ["tee", `${pusher}/${trickyName}`], "safe\n");
        wslExec(distro, ["git", "-C", pusher, "add", "--all"]);
        wslExec(distro, ["git", "-C", pusher, "commit", "-m", "special filename"]);
        wslExec(distro, ["git", "-C", pusher, "push", "origin", "main"]);
        const expectedSha = wslExec(distro, ["git", "-C", pusher, "rev-parse", "HEAD"]);

        const res = await syncCheckoutFolder(
          {
            exec: runTool,
            github: null,
            primaryOriginUrl: origin,
            inUseReason: () => null,
          },
          { kind: "wsl", path: work, wslDistro: distro, wslUser: null },
          "main",
        );

        expect(res.outcome).toBe("updated");
        expect(res.headSha).toBe(expectedSha);
        expect(wslExec(distro, ["git", "-C", work, "rev-parse", "HEAD"])).toBe(expectedSha);
        expect(() => wslExec(distro, ["test", "-e", `${work}/${markerName}`])).toThrow();
        expect(() => wslExec(distro, ["test", "-e", markerName])).toThrow();
        expect(wslExec(distro, ["cat", `${work}/${trickyName}`])).toBe("safe");
      } finally {
        try {
          wslExec(distro, ["rm", "-rf", "--", root]);
        } catch {
          // best-effort cleanup
        }
      }
    },
  );
});
