// The Node.js the macOS app brings along (§17). macOS lets a program read the keychain items it
// saved without asking, and knows it by its signature: an app binary that runs any script as
// Node.js (Electron's `runAsNode` fuse, `--inspect`) hands those items to whoever starts it. So the
// fuses are off there, the server runs in a utility process of the app, and the runner and other
// scripts run on this separate, official Node.js, which the keychain doesn't know.
//
// `AGENT_RISHI_OWN_NODE=1` packages the same layout on another OS, with the Node.js that runs
// this script, to test it there.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** From https://nodejs.org/dist/v<version>/SHASUMS256.txt; update both together. */
export const NODE = {
  version: "24.22.3",
  sha256: {
    arm64: "ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd",
    x64: "977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7",
  },
};

export const bringsNode = (platform = process.platform, env = process.env) =>
  platform === "darwin" || env.AGENT_RISHI_OWN_NODE === "1";

/**
 * `config` for an app with its own Node.js from `<dir>/<arch>`, built for `archs` only: another
 * one would come without a Node.js. `inspectable` keeps `--inspect`
 * working, which Playwright needs: for unpacked test builds only.
 */
export function withOwnNode(config, { dir, archs, inspectable }) {
  return {
    ...config,
    extraResources: [...(config.extraResources ?? []), { from: `${dir}/\${arch}`, to: "node" }],
    electronFuses: {
      ...config.electronFuses,
      runAsNode: false,
      enableNodeCliInspectArguments: inspectable,
    },
    // It keeps the Node.js project's own signature, without the app's name and entitlements.
    mac: {
      ...config.mac,
      target: config.mac.target.map((target) => ({ ...target, arch: archs })),
      signIgnore: ["Contents/Resources/node/node$"],
    },
  };
}

/** Put the Node.js for `arch`, and its license, in `<dir>/<arch>`. */
export async function stageNode(dir, arch) {
  const target = join(dir, arch);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  if (process.platform !== "darwin") {
    copyFileSync(process.execPath, join(target, "node"));
    chmodSync(join(target, "node"), 0o755);
    return;
  }
  const name = `node-v${NODE.version}-darwin-${arch}`;
  const url = `https://nodejs.org/dist/v${NODE.version}/${name}.tar.gz`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const archive = Buffer.from(await response.arrayBuffer());
  checkNode(archive, arch);
  const file = join(target, "node.tar.gz");
  writeFileSync(file, archive);
  const files = [`${name}/bin/node`, `${name}/LICENSE`];
  const { status } = spawnSync("tar", ["-xzf", file, "-C", target, ...files], { stdio: "inherit" });
  if (status !== 0) throw new Error(`Could not unpack ${name}`);
  copyFileSync(join(target, name, "bin", "node"), join(target, "node"));
  copyFileSync(join(target, name, "LICENSE"), join(target, "LICENSE"));
  chmodSync(join(target, "node"), 0o755);
  rmSync(join(target, name), { recursive: true });
  rmSync(file);
}

export function checkNode(archive, arch) {
  const expected = NODE.sha256[arch];
  if (!expected) throw new Error(`No Node.js is pinned for macOS ${arch}`);
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== expected) throw new Error(`Node.js for ${arch} has the wrong checksum: ${actual}`);
}
