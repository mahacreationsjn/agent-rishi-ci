// Writes runtime-lock.json: the npm lockfile `package.mjs` installs the packaged app's runtime
// dependencies from, and the runner image's copy of it. Run it (`pnpm --filter @agent-rishi/desktop lock-runtime`) after changing one
// of them; test/runtime-lock.test.ts fails while the file doesn't match pnpm-lock.yaml.
//
// npm resolves the versions pnpm installed here, so the app ships what was tested.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const { dependencies } = read(join(root, "package.json"));
const installed = Object.fromEntries(
  Object.keys(dependencies).map((name) => [
    name,
    read(join(root, "node_modules", ...name.split("/"), "package.json")).version,
  ]),
);

const dir = mkdtempSync(join(tmpdir(), "agent-rishi-lock-"));
try {
  const lock = (wanted) => {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "agent-rishi", private: true, dependencies: wanted }),
    );
    // Fixed flags only, so joining them for the Windows shell is safe.
    const args = ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"];
    const windows = process.platform === "win32";
    const result = spawnSync(windows ? `npm ${args.join(" ")}` : "npm", windows ? [] : args, {
      cwd: dir,
      stdio: "inherit",
      shell: windows,
    });
    if (result.status !== 0) throw new Error("npm couldn't write the lockfile");
  };
  lock(installed);
  // Again with the ranges the app's package.json names (`npm ci` compares them); npm keeps the
  // versions already in the lockfile.
  lock(dependencies);
  copyFileSync(join(dir, "package-lock.json"), join(root, "runtime-lock.json"));
  // The runner's Docker image installs the same dependencies (`apps/cli/docker`).
  copyFileSync(join(dir, "package-lock.json"), join(root, "../cli/docker/package-lock.json"));
  console.log("Wrote apps/desktop/runtime-lock.json and apps/cli/docker/package-lock.json");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
