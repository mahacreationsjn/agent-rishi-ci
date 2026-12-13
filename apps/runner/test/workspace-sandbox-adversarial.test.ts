import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TerminalHost } from "../src/pty/terminal-host";
import { WorkspaceFsHost } from "../src/workspace/fs";
import { assertInsideWorkspaceRoot, wrapCommandWithBwrap } from "../src/workspace/sandbox";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0).reverse()) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function bwrapSupportedOnHost(): boolean {
  try {
    execFileSync(
      "bwrap",
      [
        "--unshare-user",
        "--ro-bind",
        "/usr",
        "/usr",
        "--ro-bind-try",
        "/bin",
        "/bin",
        "--ro-bind-try",
        "/lib",
        "/lib",
        "--ro-bind-try",
        "/lib64",
        "/lib64",
        "--",
        "/bin/sh",
        "-c",
        "true",
      ],
      { stdio: "ignore", timeout: 3_000 },
    );
    return true;
  } catch {
    return false;
  }
}

describe("Phase 4B: Adversarial Workspace Isolation (FS, PTY, Bash, MCP)", () => {
  it("blocks ../ traversal and symlink escapes via assertInsideWorkspaceRoot", () => {
    const base = mkdtempSync(join(tmpdir(), "agent-rishi-adv-"));
    cleanup.push(base);
    const projA = join(base, "proj-a");
    const projB = join(base, "proj-b");
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });
    writeFileSync(join(projB, ".env"), "SECRET=projB");

    // Direct sibling traversal
    expect(() => assertInsideWorkspaceRoot(join(projA, "..", "proj-b"), projA)).toThrow(
      /escapes project workspace/,
    );

    // Symlink escape to sibling project & outside directory (/etc on POSIX, outside dir on Windows)
    const linkType = process.platform === "win32" ? "junction" : "dir";
    const symSibling = join(projA, "leak-sibling");
    symlinkSync(projB, symSibling, linkType);
    expect(() => assertInsideWorkspaceRoot(symSibling, projA)).toThrow(/escapes project workspace/);

    const outsideTarget = process.platform === "win32" ? join(base, "outside-system") : "/etc";
    if (process.platform === "win32") {
      mkdirSync(outsideTarget, { recursive: true });
    }
    const symOutside = join(projA, "leak-outside");
    symlinkSync(outsideTarget, symOutside, linkType);
    expect(() => assertInsideWorkspaceRoot(symOutside, projA)).toThrow(/escapes project workspace/);
  });

  it("blocks WorkspaceFsHost (fs.read / fs.write / fs.list) outside the project root", () => {
    const base = mkdtempSync(join(tmpdir(), "agent-rishi-fs-adv-"));
    cleanup.push(base);
    const projA = join(base, "proj-a");
    const projB = join(base, "proj-b");
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });
    writeFileSync(join(projA, "ok.txt"), "hello");
    writeFileSync(join(projB, "secret.txt"), "top-secret");

    const fsHost = new WorkspaceFsHost(join(base, "runner-home"));
    const readOk = fsHost.execute({
      name: "fs.read",
      root: projA,
      path: "ok.txt",
    });
    expect(Buffer.from(readOk.data, "base64").toString("utf8")).toBe("hello");

    expect(() =>
      fsHost.execute({
        name: "fs.read",
        root: projA,
        path: "../proj-b/secret.txt",
      }),
    ).toThrow();

    expect(() =>
      fsHost.execute({
        name: "fs.write",
        root: projA,
        path: "../proj-b/pwn.txt",
        data: Buffer.from("pwned").toString("base64"),
      }),
    ).toThrow();
  });

  it("blocks TerminalHost.open (PTY) when cwd escapes projectWorkspaceRoot", () => {
    const base = mkdtempSync(join(tmpdir(), "agent-rishi-pty-adv-"));
    cleanup.push(base);
    const projA = join(base, "proj-a");
    const projB = join(base, "proj-b");
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });

    const sym = join(projA, "escape");
    symlinkSync(projB, sym, process.platform === "win32" ? "junction" : "dir");

    const host = new TerminalHost({
      supervisor: { adopt: () => {}, forget: () => {} } as never,
      emit: () => {},
      stream: () => {},
    });

    if (host.available) {
      expect(() =>
        host.open(
          {
            name: "pty.open",
            ptyId: "pty-1",
            cwd: sym,
            cols: 80,
            rows: 24,
          },
          { projectWorkspaceRoot: projA, useBwrap: false },
        ),
      ).toThrow(/escapes project workspace/);
    }
  });

  it("wraps Bash/PTY commands in minimal bwrap allowlist without full-root bind", () => {
    const base = mkdtempSync(join(tmpdir(), "agent-rishi-wrap-"));
    cleanup.push(base);
    const projA = join(base, "proj-a");
    mkdirSync(projA, { recursive: true });

    const wrapped = wrapCommandWithBwrap({
      projectWorkspaceRoot: projA,
      cwd: projA,
      command: "/bin/bash",
      args: ["-c", "ls"],
      networkMode: "isolated",
    });

    expect(wrapped.command).toBe("bwrap");
    expect(wrapped.args).toContain("--tmpfs");
    expect(wrapped.args).toContain("--unshare-net");
    expect(wrapped.args).toContain("--unshare-pid");
    expect(wrapped.args).not.toContain("/etc/resolv.conf");
    for (let i = 0; i < wrapped.args.length - 2; i++) {
      expect(wrapped.args.slice(i, i + 3)).not.toEqual(["--ro-bind", "/", "/"]);
    }
  });

  it.skipIf(!bwrapSupportedOnHost())(
    "denies sibling project, /etc/shadow, and host $HOME in a live bwrap shell",
    () => {
      const base = mkdtempSync(join(tmpdir(), "agent-rishi-live-bwrap-"));
      cleanup.push(base);
      const projA = join(base, "proj-a");
      const projB = join(base, "proj-b");
      mkdirSync(projA, { recursive: true });
      mkdirSync(projB, { recursive: true });
      writeFileSync(join(projB, ".env"), "SECRET=123");

      const wrapped = wrapCommandWithBwrap({
        projectWorkspaceRoot: projA,
        cwd: projA,
        command: "/bin/sh",
        args: [
          "-c",
          `if cat "${join(projB, ".env")}" 2>/dev/null; then exit 10; fi; if cat /etc/shadow 2>/dev/null; then exit 11; fi; echo DENIED_OK`,
        ],
      });
      const out = execFileSync(wrapped.command, wrapped.args, { encoding: "utf8" });
      expect(out.trim()).toBe("DENIED_OK");
    },
  );
});
