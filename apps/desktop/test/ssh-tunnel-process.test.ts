import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SshTunnelManager } from "../src/main/ssh-tunnel";

const ssh = (host: string) => ({
  host,
  port: 22,
  username: "dev",
  identityFile: null,
  remotePort: 4317,
  knownHostFingerprint: null,
});

/**
 * Stands in for `ssh -v`: forwards (listens on) the -L port and says so, unless the host is "slow".
 * "taken": somebody else already listens on the port, and ssh ends once it signed in.
 */
const FAKE_SSH = `#!/usr/bin/env node
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("-L") + 1].split(":")[1]);
const say = (line) => process.stderr.write(line + "\\n");
const host = args.at(-1);
say("debug1: Connecting to box");
if (host === "dev@slow") setTimeout(() => { say("Connection timed out"); process.exit(255); }, 900);
else if (host === "dev@taken") {
  require("node:net").createServer((s) => s.end()).listen(port, "127.0.0.1");
  setTimeout(() => { say("bind [127.0.0.1]:" + port + ": Address already in use"); process.exit(255); }, 400);
} else require("node:net").createServer((s) => s.end()).listen(port, "127.0.0.1", () => say("debug1: Entering interactive session."));
`;

describe("the ssh process behind a tunnel", () => {
  const path = process.env.PATH;
  let dir: string;
  let disconnects: string[];
  let tunnels: SshTunnelManager;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rishi-ssh-"));
    disconnects = [];
    tunnels = new SshTunnelManager((id) => disconnects.push(id));
  });

  afterEach(() => {
    tunnels.keepOnly(null);
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  });

  it("refuses the connection, and nothing else, when ssh isn't installed", async () => {
    process.env.PATH = dir;
    const root = process.env.SystemRoot;
    process.env.SystemRoot = dir; // Windows' own OpenSSH is looked for there.
    const started = Date.now();
    await expect(tunnels.start("a", ssh("box"))).rejects.toThrow(/Couldn't start ssh/);
    if (root === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = root;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(tunnels.current("a")).toBeNull();
  });

  it.skipIf(process.platform === "win32")("ends an ssh that is still connecting", async () => {
    writeFileSync(join(dir, "ssh"), FAKE_SSH.replace("}, 900)", "}, 60_000)"));
    chmodSync(join(dir, "ssh"), 0o755);
    process.env.PATH = [dir, dirname(process.execPath), path].join(delimiter);
    const started = Date.now();
    const refused = expect(tunnels.start("slow", ssh("slow"))).rejects.toThrow();
    await new Promise((done) => setTimeout(done, 300));
    tunnels.keepOnly(null);
    await refused;
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it.skipIf(process.platform === "win32")(
    "opens a server's tunnel once, and only when ssh says that it is open",
    async () => {
      writeFileSync(join(dir, "ssh"), FAKE_SSH);
      chmodSync(join(dir, "ssh"), 0o755);
      process.env.PATH = [dir, dirname(process.execPath), path].join(delimiter);

      const slow = expect(tunnels.start("slow", ssh("slow"))).rejects.toThrow(
        "Connection timed out",
      );
      const [second, again] = await Promise.all([
        tunnels.start("b", ssh("box")),
        tunnels.start("b", ssh("box")),
      ]);
      expect(again).toEqual(second);
      // Whoever answers on the port isn't ssh: not a tunnel, and nothing is sent there.
      await expect(tunnels.start("t", ssh("taken"))).rejects.toThrow(/already in use/);
      await slow;
      expect(tunnels.current("b")).toEqual(second);
      expect(tunnels.current("t")).toBeNull();
      expect(disconnects).toEqual([]);

      tunnels.keepOnly("b");
      expect(tunnels.current("b")).toEqual(second);
      tunnels.keepOnly(null);
      await new Promise((r) => setTimeout(r, 200));
      expect(tunnels.current("b")).toBeNull();
      expect(disconnects).toEqual([]);
    },
  );
});
