import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The packaged app installs its runtime dependencies from `runtime-lock.json` (`package.mjs`):
 * exactly the versions and contents in the workspace's lockfile, never what npm finds newest on
 * release day. After changing one, run `pnpm --filter @agent-rishi/desktop lock-runtime`.
 */
const root = join(import.meta.dirname, "..");
const read = (...path: string[]) => readFileSync(join(root, ...path), "utf8");

interface Locked {
  version: string;
  resolved?: string;
  integrity?: string;
  hasInstallScript?: boolean;
  dependencies?: Record<string, string>;
}
const { packages } = JSON.parse(read("runtime-lock.json")) as { packages: Record<string, Locked> };
const { dependencies } = JSON.parse(read("package.json")) as {
  dependencies: Record<string, string>;
};

describe("runtime-lock.json", () => {
  it("locks the dependencies package.json names", () => {
    expect(packages[""]?.dependencies).toEqual(dependencies);
    for (const name of Object.keys(dependencies))
      expect(packages).toHaveProperty([`node_modules/${name}`]);
  });

  it("is what the runner's Docker image installs too", () => {
    expect(read("..", "cli", "docker", "package-lock.json")).toBe(read("runtime-lock.json"));
    const cli = JSON.parse(read("..", "cli", "package.json")) as { dependencies: unknown };
    expect(cli.dependencies).toEqual(dependencies);
  });

  it("holds only packages in pnpm-lock.yaml, with the same contents", () => {
    const pnpmLock = read("..", "..", "pnpm-lock.yaml").replaceAll("\r\n", "\n");
    for (const [path, locked] of Object.entries(packages)) {
      if (!path) continue;
      const id = `${path.split("node_modules/").at(-1)}@${locked.version}`;
      expect(locked.integrity, id).toMatch(/^sha512-/);
      expect(locked.resolved, id).toMatch(/^https:\/\/registry\.npmjs\.org\//);
      const entry = new RegExp(
        `^  '?${id.replaceAll(".", "\\.")}'?:\\n    resolution: \\{integrity: (\\S+)\\}`,
        "m",
      );
      expect(entry.exec(pnpmLock)?.[1], id).toBe(locked.integrity);
    }
  });

  it("has install scripts only where package.mjs runs them", () => {
    const scripted = Object.keys(packages).filter((path) => packages[path]?.hasInstallScript);
    expect(scripted).toEqual(["node_modules/node-pty"]);
  });
});
