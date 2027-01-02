import { accessSync, constants, existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { CliOwnership, CliUpdateMethod } from "@agent-rishi/contracts";
import {
  defaultReadFile,
  isNpmShimExt,
  matchNpmPackagePath,
  matchNpmPackageShim,
} from "./npm-match";
import type { CliUpdateSpec } from "./specs";

export interface CliOwnershipResult {
  ownership: CliOwnership;
  reason: string;
  method: CliUpdateMethod;
  /** Fixed manual command to display (or null when no safe command is known). */
  updateCommand: string | null;
  /** True only for writable npm global installs where `<pkg>@<version>` pinning works. */
  canRollback: boolean;
  /** Resolved binary name (used for Cursor `cursor-agent` vs `agent`). */
  binaryName: string;
}

export interface OwnershipOptions {
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Override symlink resolution (tests). */
  realpath?: (file: string) => string;
  /** Override directory writability check (tests). */
  isWritable?: (dir: string) => boolean;
  /** Override file existence check (tests). */
  exists?: (file: string) => boolean;
  /** Override file reading for neighbouring package.json checks (tests). */
  readFile?: (file: string) => string | undefined;
}

function defaultWritable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultRealpath(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

function norm(file: string, win: boolean): string {
  return (win ? path.win32.normalize(file) : path.posix.normalize(file))
    .replace(/\\/g, "/")
    .toLowerCase();
}

function isUnder(file: string, dir: string, win: boolean): boolean {
  const f = norm(file, win);
  const d = norm(dir, win).replace(/\/+$/, "");
  return f === d || f.startsWith(`${d}/`);
}

function isHomebrewPath(file: string, win: boolean): boolean {
  if (win) return false;
  const f = norm(file, win);
  return (
    f.startsWith("/opt/homebrew/") ||
    f.startsWith("/home/linuxbrew/") ||
    f.includes("/cellar/") ||
    f.includes("/caskroom/")
  );
}

function isSystemManagedPath(file: string, win: boolean, env: NodeJS.ProcessEnv): string | null {
  const f = norm(file, win);
  if (win) {
    const programFiles = env.ProgramFiles ?? "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    if (isUnder(file, programFiles, true) || isUnder(file, programFilesX86, true)) {
      return "Installed under Program Files";
    }
    if (f.includes("/chocolatey/")) return "Managed by Chocolatey";
    if (f.includes("/winget/")) return "Managed by winget";
    if (f.includes("/scoop/")) return "Managed by Scoop";
    return null;
  }
  if (f.startsWith("/usr/bin/") || f.startsWith("/usr/sbin/")) {
    return "Managed by the system package manager";
  }
  if (f.startsWith("/snap/")) return "Managed by Snap";
  if (f.startsWith("/nix/store/")) return "Managed by Nix";
  if (f.startsWith("/usr/lib/") || f.startsWith("/lib/")) {
    return "Managed by the system package manager";
  }
  return null;
}

/** Recognized user-local native/standalone installer folders for each provider. */
function isKnownStandaloneInstall(
  spec: CliUpdateSpec,
  resolvedPath: string,
  executablePath: string,
  opts: { win: boolean; home: string; env: NodeJS.ProcessEnv },
): string | null {
  const { win, home, env } = opts;
  const p = win ? path.win32 : path.posix;
  const localAppData = env.LOCALAPPDATA || p.join(home, "AppData", "Local");
  const codexHome = env.CODEX_HOME || p.join(home, ".codex");
  const candidates: Array<{ dir: string; label: string }> = [];

  switch (spec.providerId) {
    case "claude":
      // Official native installer (claude.ai/install.sh, install.ps1): ~/.local/bin and
      // ~/.local/share/claude on all platforms; legacy ~/.claude/local on macOS/Linux.
      candidates.push(
        { dir: p.join(home, ".local", "bin"), label: "Claude Code native installer" },
        { dir: p.join(home, ".local", "share", "claude"), label: "Claude Code native installer" },
        ...(win
          ? []
          : [{ dir: p.join(home, ".claude", "local"), label: "Claude Code local installer" }]),
      );
      break;
    case "codex":
      // Official standalone installer (chatgpt.com/codex/install.sh, install.ps1):
      // $CODEX_HOME/packages/standalone, %LOCALAPPDATA%\Programs\OpenAI\Codex\bin on Windows,
      // and ~/.local/bin on macOS/Linux.
      candidates.push(
        { dir: p.join(codexHome, "packages", "standalone"), label: "Codex standalone installer" },
        win
          ? {
              dir: p.join(localAppData, "Programs", "OpenAI", "Codex", "bin"),
              label: "Codex standalone installer",
            }
          : { dir: p.join(home, ".local", "bin"), label: "Codex standalone installer" },
      );
      break;
    case "opencode":
      // Official install script (opencode.ai/v2/install): default fallback ~/.opencode/bin.
      candidates.push({ dir: p.join(home, ".opencode", "bin"), label: "OpenCode installer" });
      break;
    case "antigravity":
      // Official installer (antigravity.google/cli/install.ps1, install.sh):
      // %LOCALAPPDATA%\agy\bin on Windows, ~/.local/bin on macOS/Linux.
      candidates.push(
        win
          ? { dir: p.join(localAppData, "agy", "bin"), label: "Antigravity CLI installer" }
          : { dir: p.join(home, ".local", "bin"), label: "Antigravity CLI installer" },
      );
      break;
    case "cursor":
      // Grok Build unified installer (x.ai/cli/unified): ~/.grok/bin on all platforms.
      // Old Cursor installer (cursor.com/install): %LOCALAPPDATA%\cursor-agent on Windows,
      // ~/.local/bin and ~/.local/share/cursor-agent elsewhere.
      candidates.push(
        { dir: p.join(home, ".grok", "bin"), label: "Grok Build installer" },
        ...(win
          ? [{ dir: p.join(localAppData, "cursor-agent"), label: "Cursor CLI installer" }]
          : [
              { dir: p.join(home, ".local", "bin"), label: "Cursor CLI installer" },
              {
                dir: p.join(home, ".local", "share", "cursor-agent"),
                label: "Cursor CLI installer",
              },
            ]),
      );
      break;
    default:
      break;
  }

  for (const c of candidates) {
    if (isUnder(executablePath, c.dir, win) || isUnder(resolvedPath, c.dir, win)) {
      return c.label;
    }
  }
  return null;
}

function binaryNameFor(spec: CliUpdateSpec, executablePath: string, win: boolean): string {
  const base = (win ? path.win32 : path.posix)
    .basename(executablePath)
    .replace(/\.(exe|cmd|bat|ps1|js|mjs|cjs)$/i, "");
  if (spec.providerId === "cursor") {
    if (base === "grok") return "grok";
    return base === "cursor-agent" ? "cursor-agent" : "agent";
  }
  return spec.binaries[0] ?? base;
}

/**
 * Determine who owns an installed agent CLI and whether Agent Rishi may update it.
 *
 * Rules:
 * - Homebrew, system paths (`/usr/bin`, `/snap`, `/nix/store`, `Program Files`, winget/scoop/choco),
 *   and non-writable directories are `system` (reported with their manual command, never forced).
 * - Writable npm global installs of the exact package name are `user` / `npm` (`canRollback: true`).
 * - Writable recognized native/standalone installer paths are `user` / `self` (still require
 *   `confirmSelfUpdate` via `--help` before running).
 * - Anything else is `unknown` (report-only, never executed).
 */
export function classifyCliOwnership(
  spec: CliUpdateSpec,
  executablePath: string,
  opts: OwnershipOptions = {},
): CliOwnershipResult {
  const platform = opts.platform ?? process.platform;
  const win = platform === "win32";
  const p = win ? path.win32 : path.posix;
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const realpath = opts.realpath ?? defaultRealpath;
  const isWritable = opts.isWritable ?? defaultWritable;
  const readFile = opts.readFile ?? defaultReadFile;
  const binaryName = binaryNameFor(spec, executablePath, win);
  const resolved = realpath(executablePath);
  const resolvedDir = p.dirname(resolved);
  const execDir = p.dirname(executablePath);
  const npmCmd = spec.npmPackage ? `npm install -g ${spec.npmPackage}@latest` : null;
  const selfCmd = spec.selfUpdateSubcommand ? `${binaryName} ${spec.selfUpdateSubcommand}` : null;

  // 1. Homebrew (always treated as package-manager owned, even though /opt/homebrew is user-writable).
  if (isHomebrewPath(resolved, win) || isHomebrewPath(executablePath, win)) {
    return {
      ownership: "system",
      reason: "Managed by Homebrew",
      method: "none",
      updateCommand: spec.brewFormula ? `brew upgrade ${spec.brewFormula}` : null,
      canRollback: false,
      binaryName,
    };
  }

  // 2. Other system / third-party package manager paths.
  const systemReason =
    isSystemManagedPath(resolved, win, env) ?? isSystemManagedPath(executablePath, win, env);
  if (systemReason) {
    return {
      ownership: "system",
      reason: systemReason,
      method: "none",
      updateCommand: npmCmd ?? selfCmd,
      canRollback: false,
      binaryName,
    };
  }

  // 3. Recognized npm global install (path inside node_modules or shim next to exact package.json).
  const npmMatch =
    matchNpmPackagePath(resolved, executablePath, spec.npmPackage, win) ??
    matchNpmPackageShim(resolved, executablePath, spec.npmPackage, win, readFile);
  if (spec.npmPackage && npmMatch) {
    const shimExecDir = npmMatch.execDir ?? execDir;
    const writable =
      isWritable(resolvedDir) &&
      isWritable(npmMatch.pkgDir) &&
      isWritable(npmMatch.nodeModulesDir) &&
      isWritable(shimExecDir);
    if (!writable) {
      return {
        ownership: "system",
        reason: "Global npm directory is not writable by this user",
        method: "none",
        updateCommand: npmCmd,
        canRollback: false,
        binaryName,
      };
    }
    return {
      ownership: "user",
      reason: `Installed via npm (${spec.npmPackage})`,
      method: "npm",
      updateCommand: npmCmd,
      canRollback: true,
      binaryName,
    };
  }

  // 4. Recognized native/standalone installer folder.
  const standaloneReason = isKnownStandaloneInstall(spec, resolved, executablePath, {
    win,
    home,
    env,
  });
  if (standaloneReason) {
    if (!isWritable(resolvedDir)) {
      return {
        ownership: "system",
        reason: `${standaloneReason} directory is not writable by this user`,
        method: "none",
        updateCommand: selfCmd ?? npmCmd,
        canRollback: false,
        binaryName,
      };
    }
    if (!spec.selfUpdateSubcommand) {
      return {
        ownership: "unknown",
        reason: `${standaloneReason} has no built-in update command`,
        method: "none",
        updateCommand: npmCmd,
        canRollback: false,
        binaryName,
      };
    }
    return {
      ownership: "user",
      reason: standaloneReason,
      method: "self",
      updateCommand: selfCmd,
      canRollback: false,
      binaryName,
    };
  }

  // 5. Directory not writable even though path wasn't matched above -> system-owned.
  if (!isWritable(resolvedDir)) {
    return {
      ownership: "system",
      reason: "Install directory is not writable by this user",
      method: "none",
      updateCommand: null,
      canRollback: false,
      binaryName,
    };
  }

  // 6. Unrecognized installer location -> report-only.
  const unknownReason =
    spec.npmPackage && isNpmShimExt(executablePath, win)
      ? `Not in a known installer folder and no matching ${spec.npmPackage} package was found beside it`
      : `Not in a known installer folder for ${spec.displayName}`;
  return {
    ownership: "unknown",
    reason: unknownReason,
    method: "none",
    updateCommand: null,
    canRollback: false,
    binaryName,
  };
}

/** Convenience helper to check whether a path exists (exported for tests). */
export function pathExists(file: string): boolean {
  return existsSync(file);
}
