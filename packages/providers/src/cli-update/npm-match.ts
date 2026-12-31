import { readFileSync } from "node:fs";
import path from "node:path";

export interface NpmInstallMatch {
  execDir?: string;
  nodeModulesDir: string;
  pkgDir: string;
}

function norm(file: string, win: boolean): string {
  return (win ? path.win32.normalize(file) : path.posix.normalize(file))
    .replace(/\\/g, "/")
    .toLowerCase();
}

export function defaultReadFile(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

export function isNpmShimExt(file: string, win: boolean): boolean {
  const ext = (win ? path.win32 : path.posix).extname(file).toLowerCase();
  return ext === "" || ext === ".cmd" || ext === ".ps1";
}

/** Match an npm global install whose resolved or executable path lies inside `node_modules/<pkg>/`. */
export function matchNpmPackagePath(
  resolvedPath: string,
  executablePath: string,
  npmPackage: string | null,
  win: boolean,
): NpmInstallMatch | null {
  if (!npmPackage) return null;
  const p = win ? path.win32 : path.posix;
  const pkgFragment = `/node_modules/${npmPackage.toLowerCase()}/`;
  const matchPath = norm(resolvedPath, win).includes(pkgFragment)
    ? resolvedPath
    : norm(executablePath, win).includes(pkgFragment)
      ? executablePath
      : null;
  if (!matchPath) return null;
  const matchIdx = norm(matchPath, win).indexOf(pkgFragment);
  const prefixDir = matchIdx >= 0 ? matchPath.slice(0, matchIdx) : p.dirname(matchPath);
  const nodeModulesDir = p.join(prefixDir, "node_modules");
  return {
    nodeModulesDir,
    pkgDir: p.join(nodeModulesDir, ...npmPackage.split("/")),
  };
}

/**
 * Match an npm global shim (`.cmd`, `.ps1`, or extensionless shell script) by verifying that the
 * neighbouring `node_modules/<pkg>/package.json` exists and declares the exact expected name.
 */
export function matchNpmPackageShim(
  resolvedPath: string,
  executablePath: string,
  npmPackage: string | null,
  win: boolean,
  readFile: (file: string) => string | undefined,
): NpmInstallMatch | null {
  if (!npmPackage) return null;
  const p = win ? path.win32 : path.posix;
  const pkgParts = npmPackage.split("/");
  const candidates =
    executablePath === resolvedPath ? [executablePath] : [executablePath, resolvedPath];
  for (const file of candidates) {
    if (!isNpmShimExt(file, win)) continue;
    const execDir = p.dirname(file);
    const nodeModulesDirs = win
      ? [p.join(execDir, "node_modules")]
      : p.basename(execDir).toLowerCase() === "bin"
        ? [p.join(p.dirname(execDir), "lib", "node_modules"), p.join(execDir, "node_modules")]
        : [p.join(execDir, "node_modules")];
    for (const nodeModulesDir of nodeModulesDirs) {
      const pkgDir = p.join(nodeModulesDir, ...pkgParts);
      const raw = readFile(p.join(pkgDir, "package.json"));
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (
          parsed !== null &&
          typeof parsed === "object" &&
          (parsed as { name?: unknown }).name === npmPackage
        ) {
          return { execDir, nodeModulesDir, pkgDir };
        }
      } catch {
        // Invalid package.json never counts as a match.
      }
    }
  }
  return null;
}
