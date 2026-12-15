import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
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
    const own = onThisHost(start({ sandbox: { hide: ["/server/other"] } }), {
      home,
      backend: "wsl",
    });
    expect(own).toMatchObject({ options: { sandbox: { hide: [other] } } });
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
