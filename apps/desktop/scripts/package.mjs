// Packages the desktop app with electron-builder (§17). Run after `pnpm build`.
//
//   node scripts/package.mjs [--dir] [--publish never|always] [--arch x64|arm64 ...]
//
// --dir      unpacked app only (release/<platform>-unpacked), no installer: fast, for tests
//            (Playwright can attach to it on macOS too, which it can't to the app in an installer).
// --publish  `always` uploads installers and update metadata to the GitHub Release (CI).
// --edition-release embeds the configured edition feed; upload is handled by the release job.
// --arch     architectures to build (default: the host's; macOS release builds pass both).
//
// Steps: stage the app in .stage/app (dist/ plus a package.json naming the runtime
// dependencies), install those with npm (production only, the exact versions and contents in
// runtime-lock.json, plus the keychain module's binary for every target architecture), then run electron-builder on the stage. pnpm's symlinked
// node_modules never reach the app.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Arch, build, Platform } from "electron-builder";
import { editionPackaging, loadEdition } from "../../../scripts/release/edition-build.mjs";
import baseConfig, { keyringBinary } from "../electron-builder.config.mjs";
import { assertNsisPathsFit } from "./nsis-paths.mjs";
import { bringsNode, stageNode, withOwnNode } from "./own-node.mjs";

const root = resolve(import.meta.dirname, "..");
const { values } = parseArgs({
  options: {
    dir: { type: "boolean", default: false },
    edition: { type: "string" },
    "edition-release": { type: "boolean", default: false },
    publish: { type: "string", default: "never" },
    arch: { type: "string", multiple: true },
  },
});
const edition = values.edition === undefined ? null : await loadEdition(values.edition);
const editionRelease = values["edition-release"];
if (editionRelease && !edition) throw new Error("--edition-release needs --edition");
if (edition && values.publish !== "never")
  throw new Error("The edition workflow uploads installers");
const archs = values.arch?.length ? values.arch : [process.arch];
const nodeDir = ".stage/node";
const base = bringsNode()
  ? withOwnNode(baseConfig, { dir: nodeDir, archs, inspectable: values.dir })
  : baseConfig;
const config = edition ? editionPackaging(base, edition, process.platform, editionRelease) : base;
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const require = createRequire(join(root, "package.json"));
const electronVersion = JSON.parse(
  readFileSync(require.resolve("electron/package.json"), "utf8"),
).version;

/** The installed electron package's dist folder, after making sure its binary is downloaded. */
function electronDistDir() {
  require("electron");
  return join(dirname(require.resolve("electron/package.json")), "dist");
}

if (!existsSync(join(root, "dist", "main.js")) || !existsSync(join(root, "dist", "web"))) {
  throw new Error("apps/desktop/dist is missing: run `pnpm build` first");
}
// Windows installers only (`--dir` builds no installer): fail now, not after minutes of packing.
if (process.platform === "win32" && !values.dir) {
  assertNsisPathsFit(join(root, "package.json"));
}

// 1. Stage.
const stage = join(root, config.directories.app);
rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
mkdirSync(stage, { recursive: true });
cpSync(join(root, "dist"), join(stage, "dist"), {
  recursive: true,
  filter: (src) => !src.endsWith(".map"),
});
writeFileSync(
  join(stage, "package.json"),
  `${JSON.stringify(
    {
      name: edition ? `agent-rishi-${edition.id}` : "agent-rishi",
      productName: config.productName,
      desktopName: edition ? `agent-rishi-${edition.id}.desktop` : "agent-rishi.desktop",
      ...(edition
        ? {
            agentRishiEdition: edition,
            agentRishiEditionRelease: editionRelease,
          }
        : {}),
      version: pkg.version,
      description: "A local-first harness for coding agents.",
      author: "sventkrtl",
      license: "MIT",
      homepage: "https://github.com/sventkrtl/agent-rishi",
      type: "module",
      main: "dist/main.js",
      dependencies: pkg.dependencies,
    },
    null,
    2,
  )}\n`,
);
for (const file of ["LICENSE"]) {
  const from = resolve(root, "..", "cli", file);
  if (existsSync(from)) cpSync(from, join(stage, file));
}

// 2. Runtime dependencies (native modules are Node-API: the same binaries work in Electron).
const npm = (args) => {
  // Every argument is a fixed flag or a package spec, so joining them for the Windows shell is safe.
  const result =
    process.platform === "win32"
      ? spawnSync(`npm ${args.join(" ")}`, { cwd: stage, stdio: "inherit", shell: true })
      : spawnSync("npm", args, { cwd: stage, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`npm ${args.join(" ")} failed`);
};
// Only what the committed lockfile names, checked against its hashes. Install scripts run for the
// one package that needs them (node-pty builds its Linux binary), never for the others.
cpSync(join(root, "runtime-lock.json"), join(stage, "package-lock.json"));
npm(["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"]);
npm(["rebuild", "node-pty"]);
const keyring = JSON.parse(
  readFileSync(join(stage, "node_modules", "@napi-rs", "keyring", "package.json"), "utf8"),
);
const missing = archs
  .map((arch) => keyringBinary(process.platform, arch))
  .filter((name) => name && !existsSync(join(stage, "node_modules", ...name.split("/"))));
if (missing.length) {
  npm([
    "install",
    "--no-save",
    "--force",
    "--no-audit",
    "--no-fund",
    "--ignore-scripts",
    ...missing.map((name) => `${name}@${keyring.version}`),
  ]);
}

if (bringsNode()) for (const arch of archs) await stageNode(join(root, nodeDir), arch);

// The lockfile did its job; it is no part of the app.
rmSync(join(stage, "package-lock.json"), { force: true });

// 3. Build.
const platform = { win32: Platform.WINDOWS, darwin: Platform.MAC, linux: Platform.LINUX }[
  process.platform
];
const archList = archs.map((a) => Arch[a]);
if (archList.some((a) => a === undefined)) throw new Error(`Unknown --arch in ${archs.join(", ")}`);
const hostOnly = archs.length === 1 && archs[0] === process.arch;
const targets = platform.createTarget(values.dir ? ["dir"] : null, ...archList);
// The stage was installed with npm and has no lockfile left. The inherited pnpm user agent
// would select electron-builder's pnpm collector and fall back to workspace dependencies.
process.env.npm_config_user_agent = "npm";
const artifacts = await build({
  projectDir: root,
  targets,
  publish: values.publish,
  config: {
    ...config,
    electronVersion,
    // The installed Electron for host builds; electron-builder downloads other architectures.
    // (The electron package downloads its binary on first `require`.) electronDist is the
    // package's dist folder: `require("electron")` returns the executable, which on macOS sits
    // inside dist/Electron.app/Contents/MacOS, so its parent folder is not dist there.
    ...(hostOnly ? { electronDist: electronDistDir() } : {}),
  },
});
for (const file of artifacts) console.log(`built ${file}`);
