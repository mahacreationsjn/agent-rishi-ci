/**
 * A "published-style" copy of the current build for self-update tests (§16): `dist/` and
 * `package.json` copied out of the repository (so the launcher sees an npm install, not a
 * source checkout), optionally relabelled. With `copyDeps`, the native modules and
 * playwright-core are copied into `<base>/node_modules`, where both this copy and versions
 * installed under `<base>/...` find them without a network install. Copied, not linked: a test
 * that is stopped leaves its folder in the temp folder, and a program that cleans that one up may
 * follow a link and empty the workspace's own packages.
 */
import { cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { CLI_ROOT } from "./fake-registry";

const RUNTIME_DEPS = ["node-pty", "playwright-core", "@napi-rs/keyring"];

export function installPublishedCopy(
  base: string,
  opts: { version?: string; copyDeps?: boolean } = {},
): string {
  const root = join(base, "install", "node_modules", "agent-rishi");
  mkdirSync(root, { recursive: true });
  cpSync(join(CLI_ROOT, "dist"), join(root, "dist"), { recursive: true });
  const pkg = JSON.parse(readFileSync(join(CLI_ROOT, "package.json"), "utf8"));
  if (opts.version) pkg.version = opts.version;
  writeFileSync(join(root, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  if (opts.copyDeps) copyRuntimeDeps(base);
  return join(root, "dist", "cli.js");
}

/**
 * Copy the CLI's runtime dependencies (from the workspace install) into `<base>/node_modules`, each
 * with what pnpm keeps beside it: its own dependencies, such as a native module for this platform.
 */
function copyRuntimeDeps(base: string): void {
  const require = createRequire(join(CLI_ROOT, "package.json"));
  for (const dep of RUNTIME_DEPS) {
    const own = realpathSync.native(dirname(require.resolve(`${dep}/package.json`)));
    const beside = own.slice(0, own.lastIndexOf("node_modules") + "node_modules".length);
    cpSync(beside, join(base, "node_modules"), { recursive: true, dereference: true });
  }
}
