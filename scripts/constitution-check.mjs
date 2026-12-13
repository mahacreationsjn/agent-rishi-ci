#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SKIP_DIRS = new Set([
  "dist",
  "node_modules",
  ".stage",
  "drizzle",
  "test",
  "tests",
  "e2e",
  "support",
  "fixtures",
]);

function walkSourceFiles(rootDir, topDirs) {
  const out = [];
  function walk(dir) {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (SKIP_DIRS.has(name)) continue;
      const full = join(dir, name);
      const rel = relative(rootDir, full).replaceAll("\\", "/");
      if (rel.startsWith("apps/web/src/components/ui/")) continue;
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(name) && !/\.d\.ts$|\.test\.|\.spec\./.test(name)) {
        out.push({ rel, full });
      }
    }
  }
  for (const top of topDirs) walk(join(rootDir, top));
  return out;
}

function walkTestFiles(rootDir) {
  const out = [];
  function walk(dir) {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (name === "dist" || name === "node_modules" || name === ".stage") continue;
      const full = join(dir, name);
      const rel = relative(rootDir, full).replaceAll("\\", "/");
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (/\.test\.(ts|tsx|mjs)$/.test(name)) out.push({ rel, full });
    }
  }
  for (const top of ["apps", "packages", "editions"]) walk(join(rootDir, top));
  return out;
}

/**
 * Checks Engineering Constitution rules across the repository (`M1`):
 * - CONST-01/02: Biome `noRestrictedImports` edition isolation rule remains configured.
 * - CONST-03: New TS/TSX source modules stay <= `maxNewFileLines`; grandfathered modules stay <= ceiling.
 * - CONST-05: Protected workflow defaults (`FactoryLimits.autoMerge` defaults `false`) stay intact.
 * - CONST-06: Cross-platform tests guard `"/etc"` POSIX symlink/path probes when not Linux-scoped.
 */
export function runConstitutionChecks(rootDir = DEFAULT_ROOT) {
  const errors = [];
  const baselinePath = join(rootDir, "scripts/constitution-baselines.json");
  if (!existsSync(baselinePath)) {
    return [`Missing scripts/constitution-baselines.json at ${baselinePath}`];
  }
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  const maxNew = baseline.maxNewFileLines ?? 400;
  const grandfathered = baseline.grandfatheredMaxLines ?? {};

  // CONST-03: Module size ratchet
  for (const { rel, full } of walkSourceFiles(rootDir, ["apps", "packages", "editions"])) {
    const lines = readFileSync(full, "utf8").split(/\r?\n/).length;
    const ceiling = Object.hasOwn(grandfathered, rel) ? grandfathered[rel] : maxNew;
    if (lines > ceiling) {
      errors.push(
        `CONST-03 (${rel}): ${lines} lines exceeds ceiling ${ceiling}. Split into smaller modules.`,
      );
    }
  }

  // CONST-01: Edition boundary lint config present
  const biomePath = join(rootDir, "biome.json");
  if (existsSync(biomePath)) {
    const biome = readFileSync(biomePath, "utf8");
    if (
      !biome.includes("@agent-rishi/edition-solo") ||
      !biome.includes("@agent-rishi/edition-enterprise")
    ) {
      errors.push("CONST-01 (biome.json): missing edition isolation noRestrictedImports rules.");
    }
  }

  // CONST-05: Protected FactoryLimits autoMerge default must stay false
  const factoryContract = join(rootDir, "packages/contracts/src/factory.ts");
  if (existsSync(factoryContract)) {
    const src = readFileSync(factoryContract, "utf8");
    if (!/autoMerge:\s*z\.boolean\(\)\.default\(false\)/.test(src)) {
      errors.push(
        "CONST-05 (packages/contracts/src/factory.ts): FactoryLimits.autoMerge default must remain false.",
      );
    }
  }

  // CONST-06: Cross-platform POSIX `/etc` symlink guard in tests
  for (const { rel, full } of walkTestFiles(rootDir)) {
    if (rel.includes("wsl-") || rel.includes("linux")) continue;
    const src = readFileSync(full, "utf8");
    if (
      /symlinkSync\(\s*["']\/etc(?:\/[^"']*)?["']/.test(src) &&
      !src.includes('process.platform === "win32"') &&
      !src.includes('process.platform !== "win32"')
    ) {
      errors.push(`CONST-06 (${rel}): unguarded POSIX symlinkSync("/etc...") breaks on Windows.`);
    }
  }

  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = runConstitutionChecks();
  if (errors.length > 0) {
    console.error("Engineering Constitution checks failed:");
    for (const err of errors) console.error(`- ${err}`);
    process.exit(1);
  }
  console.log("Engineering Constitution checks passed.");
}
