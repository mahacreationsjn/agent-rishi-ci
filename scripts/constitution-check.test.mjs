import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runConstitutionChecks } from "./constitution-check.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const temps = [];

afterEach(() => {
  for (const dir of temps.splice(0).reverse()) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function sandboxRepo() {
  const dir = mkdtempSync(join(tmpdir(), "agent-rishi-const-"));
  temps.push(dir);
  for (const rel of [
    "scripts/constitution-baselines.json",
    "biome.json",
    "packages/contracts/src/factory.ts",
  ]) {
    mkdirSync(join(dir, dirname(rel)), { recursive: true });
    copyFileSync(join(REPO_ROOT, rel), join(dir, rel));
  }
  return dir;
}

describe("Engineering Constitution checks", () => {
  it("passes on the current repository", () => {
    expect(runConstitutionChecks(REPO_ROOT)).toEqual([]);
  });

  it("CONST-03: flags a new source module over 400 lines", () => {
    const dir = sandboxRepo();
    mkdirSync(join(dir, "apps/server/src"), { recursive: true });
    writeFileSync(
      join(dir, "apps/server/src/bloated.ts"),
      Array.from({ length: 405 }, (_, i) => `export const v${i} = ${i};`).join("\n"),
    );
    expect(runConstitutionChecks(dir)).toEqual([
      expect.stringContaining(
        "CONST-03 (apps/server/src/bloated.ts): 405 lines exceeds ceiling 400",
      ),
    ]);
  });

  it("CONST-05: flags changing FactoryLimits.autoMerge default to true", () => {
    const dir = sandboxRepo();
    const factoryPath = join(dir, "packages/contracts/src/factory.ts");
    writeFileSync(
      factoryPath,
      readFileSync(factoryPath, "utf8").replace(
        "autoMerge: z.boolean().default(false)",
        "autoMerge: z.boolean().default(true)",
      ),
    );
    expect(runConstitutionChecks(dir)).toEqual([
      expect.stringContaining("CONST-05 (packages/contracts/src/factory.ts)"),
    ]);
  });

  it("CONST-06: flags unguarded symlinkSync('/etc') in cross-platform tests", () => {
    const dir = sandboxRepo();
    mkdirSync(join(dir, "apps/runner/test"), { recursive: true });
    writeFileSync(
      join(dir, "apps/runner/test/bad.test.ts"),
      'import { symlinkSync } from "node:fs";\nsymlinkSync("/etc", "link");\n',
    );
    expect(runConstitutionChecks(dir)).toEqual([
      expect.stringContaining("CONST-06 (apps/runner/test/bad.test.ts)"),
    ]);
  });
});
