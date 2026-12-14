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

/** Stands in for `ssh`: forwards (listens on) the -L port, unless the host is "slow". */
const FAKE_SSH = `#!/usr/bin/env node
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("-L") + 1].split(":")[1]);
if (args.at(-1) === "dev@slow") setInterval(() => {}, 1000);
else require("node:net").createServer((s) => s.end()).listen(port, "127.0.0.1");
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
    tunnels.stop();
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  });

  it("refuses the connection, and nothing else, when ssh isn't installed", async () => {
    process.env.PATH = dir;
    const started = Date.now();
    await expect(tunnels.start("a", ssh("box"))).rejects.toThrow(/Couldn't start ssh/);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(tunnels.current()).toBeNull();
  });

  it.skipIf(process.platform === "win32")(
    "keeps the newer tunnel when an earlier one gives up",
    async () => {
      writeFileSync(join(dir, "ssh"), FAKE_SSH);
      chmodSync(join(dir, "ssh"), 0o755);
      process.env.PATH = [dir, dirname(process.execPath), path].join(delimiter);

      const first = tunnels.start("slow", ssh("slow"));
      const gaveUp = first.then(
        () => "opened",
        () => "gave up",
      );
      await new Promise((r) => setTimeout(r, 300));
      const second = await tunnels.start("b", ssh("box"));
      expect(await gaveUp).toBe("gave up");

      expect(tunnels.current()).toEqual(second);
      expect(disconnects).toEqual([]);
    },
  );
});
