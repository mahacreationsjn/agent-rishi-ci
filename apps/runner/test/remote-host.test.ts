import { existsSync, mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RunnerCommand, SessionOptions } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProcessSupervisor } from "../src/process/supervisor";
import { onThisHost, removeClone } from "../src/remote-host";
import { deleteTree } from "../src/workspace/delete-tree";

let root: string;
let home: string;
const sid = "0123456789abcdef";

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "agent-rishi-host-")));
  home = join(root, "app--11111111", ".runner-ssh-1");
  mkdirSync(home, { recursive: true });
});
afterEach(() => deleteTree(root));

const start = (extra: object = {}): RunnerCommand => ({
  name: "session.start",
  sessionId: sid,
  providerId: "fake",
  options: SessionOptions.parse({
    sessionId: sid,
    role: "agent",
    cwd: join(home, "ws", "01234567"),
    autonomy: "auto",
    agentRishiHome: "/server/home",
    artifactsDir: "/server/home/artifacts/s",
    ...extra,
  }),
});

describe("commands on a runner with a disk of its own", () => {
  it("guard this machine's data folder, not the server's", () => {
    const artifactsDir = join(home, "artifacts", sid);
    expect(onThisHost(start(), { home, backend: "ssh" })).toMatchObject({
      options: { agentRishiHome: home, artifactsDir },
    });
    expect(existsSync(artifactsDir)).toBe(true);
    const local = start();
    expect(onThisHost(local, { home, backend: "local" })).toBe(local);
  });

  it("hide the other projects of the same workspace root from a sandbox", () => {
    const other = join(root, "other--22222222");
    mkdirSync(other);
    mkdirSync(join(root, "bin"));
    const later = join(root, "added-later--00000000");
    const own = onThisHost(start({ sandbox: { hide: ["/server/other"] } }), {
      home,
      backend: "wsl",
    });
    expect(own).toMatchObject({ options: { sandbox: { hide: [other, later] } } });
  });

  it("hide the runners next to this one, and projects in the other workspace roots", () => {
    const beside = join(root, "app--11111111", ".runner-ssh-2");
    const elsewhere = join(root, "elsewhere");
    const same = join(elsewhere, "app--11111111");
    for (const dir of [beside, same, join(elsewhere, "tools")]) mkdirSync(dir, { recursive: true });
    const command = onThisHost(start({ sandbox: { hide: [elsewhere, join(root, "missing")] } }), {
      home,
      backend: "ssh",
    });
    const { sandbox } = (command as { options: SessionOptions }).options;
    expect(sandbox?.hide).toEqual([
      beside,
      join(root, "added-later--00000000"),
      same,
      join(elsewhere, "added-later--00000000"),
    ]);
  });

  it.skipIf(process.platform === "win32")("keep attached files from other users", () => {
    mkdirSync(join(home, "artifacts", sid), { recursive: true, mode: 0o755 });
    onThisHost(start(), { home, backend: "ssh" });
    for (const dir of [join(home, "artifacts"), join(home, "artifacts", sid)]) {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
  });

  it("make the folder for attached files with the workspace", () => {
    const prepare: RunnerCommand = {
      name: "workspace.prepare",
      sessionId: sid,
      strategy: "clone",
      remoteUrl: "https://example.com/a.git",
      setupCommands: [],
    };
    expect(onThisHost(prepare, { home, backend: "ssh" })).toBe(prepare);
    expect(existsSync(join(home, "artifacts", sid))).toBe(true);
    const outside = { ...prepare, sessionId: "../../x" };
    expect(() => onThisHost(outside, { home, backend: "ssh" })).toThrow("can't name a folder");
  });

  it("remove a session's clone and files, and nothing else", async () => {
    const clone = join(home, "ws", "01234567");
    const files = join(home, "artifacts", sid);
    const other = join(home, "ws", "fedcba98");
    for (const dir of [clone, other, files]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "f"), "x");
    }
    // A clone has a `.git` folder, where a worktree has a file.
    mkdirSync(join(clone, ".git", "refs"), { recursive: true });
    writeFileSync(join(clone, ".git", "HEAD"), "ref: refs/heads/main\n");
    const terminals = { closeUnder: async () => undefined };
    const ctx = { home, supervisor: new ProcessSupervisor(), terminals };
    await removeClone({ name: "workspace.removeClone", sessionId: sid }, ctx);
    expect([clone, files, other].map((d) => existsSync(d))).toEqual([false, false, true]);
    // Again, for an archive that is retried.
    await removeClone({ name: "workspace.removeClone", sessionId: sid }, ctx);
  });
});
