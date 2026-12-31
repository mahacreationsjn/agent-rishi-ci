import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_UPDATE_SPECS, classifyCliOwnership } from "../src";

const tempDirs: string[] = [];

function existsOrUndefined(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** Reads a file by its Windows path, on Linux and macOS too, where `\` is no separator. */
const readWindowsPath = (file: string) => existsOrUndefined(file.replaceAll("\\", path.sep));

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function touch(file: string, content = "stub"): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("classifyCliOwnership npm shim layouts", () => {
  const npmSpecs = [
    { spec: CLI_UPDATE_SPECS.claude, bin: "claude", pkg: "@anthropic-ai/claude-code" },
    { spec: CLI_UPDATE_SPECS.codex, bin: "codex", pkg: "@openai/codex" },
    { spec: CLI_UPDATE_SPECS.opencode, bin: "opencode", pkg: "@opencode/cli" },
    { spec: CLI_UPDATE_SPECS.gemini, bin: "gemini", pkg: "@google/gemini-cli" },
  ] as const;

  for (const { spec, bin, pkg } of npmSpecs) {
    it(`recognises Windows .cmd, .ps1, and shell shims for ${spec.displayName}`, () => {
      const prefix = makeTempDir(`ar-npm-win-${bin}-`);
      touch(
        path.join(prefix, "node_modules", ...pkg.split("/"), "package.json"),
        JSON.stringify({ name: pkg }),
      );
      const shims = [
        touch(
          path.join(prefix, `${bin}.cmd`),
          `@echo off\r\n"%dp0%\\node_modules\\${pkg}\\bin\\${bin}.js" %*\r\n`,
        ),
        touch(path.join(prefix, `${bin}.ps1`), `# pwsh shim\r\n`),
        touch(path.join(prefix, bin), `#!/bin/sh\n`),
      ];
      for (const shim of shims) {
        const res = classifyCliOwnership(spec, shim, {
          platform: "win32",
          readFile: readWindowsPath,
          home: "C:\\Users\\me",
          realpath: (p) => p,
          isWritable: () => true,
        });
        expect(res.ownership, shim).toBe("user");
        expect(res.method, shim).toBe("npm");
        expect(res.canRollback, shim).toBe(true);
        expect(res.updateCommand, shim).toBe(`npm install -g ${pkg}@latest`);
      }
    });
  }

  it("recognises POSIX prefix/bin shell shim via prefix/lib/node_modules/<pkg>/package.json", () => {
    const prefix = makeTempDir("ar-npm-posix-");
    touch(path.join(prefix, "bin", "opencode"), "#!/bin/sh\n");
    touch(
      path.join(prefix, "lib", "node_modules", "@opencode", "cli", "package.json"),
      JSON.stringify({ name: "@opencode/cli" }),
    );
    const posixPrefix = "/home/user/.npm-global";
    const shim = `${posixPrefix}/bin/opencode`;
    const res = classifyCliOwnership(CLI_UPDATE_SPECS.opencode, shim, {
      platform: "linux",
      home: "/home/user",
      realpath: (p) => p,
      isWritable: () => true,
      readFile: (file) => {
        if (!file.startsWith(`${posixPrefix}/`)) return undefined;
        const real = path.join(prefix, ...file.slice(posixPrefix.length + 1).split("/"));
        return existsOrUndefined(real);
      },
    });
    expect(res.ownership).toBe("user");
    expect(res.method).toBe("npm");
    expect(res.canRollback).toBe(true);
  });

  it("keeps a shim report-only when neighbouring package.json has a different name", () => {
    const prefix = makeTempDir("ar-npm-wrong-name-");
    const shim = touch(path.join(prefix, "opencode.cmd"), "@echo off\r\n");
    touch(
      path.join(prefix, "node_modules", "@opencode", "cli", "package.json"),
      JSON.stringify({ name: "some-other-package" }),
    );
    const res = classifyCliOwnership(CLI_UPDATE_SPECS.opencode, shim, {
      platform: "win32",
      readFile: readWindowsPath,
      home: "C:\\Users\\me",
      realpath: (p) => p,
      isWritable: () => true,
    });
    expect(res.ownership).toBe("unknown");
    expect(res.method).toBe("none");
    expect(res.updateCommand).toBeNull();
    expect(res.reason).toContain("@opencode/cli");
  });

  it("keeps a user's own .cmd report-only when no package sits beside it", () => {
    const dir = makeTempDir("ar-user-cmd-");
    const shim = touch(path.join(dir, "opencode.cmd"), "@echo off\r\necho custom\r\n");
    const res = classifyCliOwnership(CLI_UPDATE_SPECS.opencode, shim, {
      platform: "win32",
      readFile: readWindowsPath,
      home: "C:\\Users\\me",
      realpath: (p) => p,
      isWritable: () => true,
    });
    expect(res.ownership).toBe("unknown");
    expect(res.method).toBe("none");
    expect(res.updateCommand).toBeNull();
  });

  it("keeps a shim report-only when neighbouring package.json is invalid JSON", () => {
    const prefix = makeTempDir("ar-npm-bad-json-");
    const shim = touch(path.join(prefix, "codex.ps1"), "# custom\n");
    touch(path.join(prefix, "node_modules", "@openai", "codex", "package.json"), "{broken");
    const res = classifyCliOwnership(CLI_UPDATE_SPECS.codex, shim, {
      platform: "win32",
      readFile: readWindowsPath,
      home: "C:\\Users\\me",
      realpath: (p) => p,
      isWritable: () => true,
    });
    expect(res.ownership).toBe("unknown");
    expect(res.method).toBe("none");
  });

  it("marks matched npm shim as system when directories are not writable", () => {
    const prefix = makeTempDir("ar-npm-ro-");
    const shim = touch(path.join(prefix, "opencode.cmd"), "@echo off\r\n");
    touch(
      path.join(prefix, "node_modules", "@opencode", "cli", "package.json"),
      JSON.stringify({ name: "@opencode/cli" }),
    );
    const res = classifyCliOwnership(CLI_UPDATE_SPECS.opencode, shim, {
      platform: "win32",
      readFile: readWindowsPath,
      home: "C:\\Users\\me",
      realpath: (p) => p,
      isWritable: () => false,
    });
    expect(res.ownership).toBe("system");
    expect(res.method).toBe("none");
    expect(res.canRollback).toBe(false);
    expect(res.updateCommand).toBe("npm install -g @opencode/cli@latest");
  });
});

describe("classifyCliOwnership standalone installer layouts", () => {
  it("recognises official Windows layouts in real temp directories", () => {
    const root = makeTempDir("ar-win-installers-");
    const home = path.join(root, "Users", "me");
    const localAppData = path.join(home, "AppData", "Local");
    const codexHome = path.join(home, ".codex");
    const env = { LOCALAPPDATA: localAppData, CODEX_HOME: codexHome };

    const cases = [
      { spec: CLI_UPDATE_SPECS.claude, file: path.join(home, ".local", "bin", "claude.exe") },
      {
        spec: CLI_UPDATE_SPECS.claude,
        file: path.join(home, ".local", "share", "claude", "versions", "2.1.300", "claude.exe"),
      },
      {
        spec: CLI_UPDATE_SPECS.codex,
        file: path.join(localAppData, "Programs", "OpenAI", "Codex", "bin", "codex.exe"),
      },
      {
        spec: CLI_UPDATE_SPECS.codex,
        file: path.join(codexHome, "packages", "standalone", "current", "bin", "codex.exe"),
      },
      {
        spec: CLI_UPDATE_SPECS.opencode,
        file: path.join(home, ".opencode", "bin", "opencode.exe"),
      },
      {
        spec: CLI_UPDATE_SPECS.antigravity,
        file: path.join(localAppData, "agy", "bin", "agy.exe"),
      },
      { spec: CLI_UPDATE_SPECS.cursor, file: path.join(localAppData, "cursor-agent", "agent.cmd") },
    ];

    for (const { spec, file } of cases) {
      touch(file);
      const res = classifyCliOwnership(spec, file, {
        platform: "win32",
        readFile: readWindowsPath,
        home,
        env,
        realpath: (p) => p,
        isWritable: () => true,
      });
      expect(res.ownership, file).toBe("user");
      expect(res.method, file).toBe("self");
      expect(res.canRollback, file).toBe(false);
    }
  });

  for (const platform of ["darwin", "linux"] as const) {
    it(`recognises official ${platform} standalone layouts`, () => {
      const home = platform === "darwin" ? "/Users/me" : "/home/me";
      const env = { CODEX_HOME: `${home}/.codex` };
      const cases = [
        { spec: CLI_UPDATE_SPECS.claude, file: `${home}/.local/bin/claude` },
        {
          spec: CLI_UPDATE_SPECS.claude,
          file: `${home}/.local/share/claude/versions/2.1.300/claude`,
        },
        { spec: CLI_UPDATE_SPECS.claude, file: `${home}/.claude/local/claude` },
        { spec: CLI_UPDATE_SPECS.codex, file: `${home}/.local/bin/codex` },
        {
          spec: CLI_UPDATE_SPECS.codex,
          file: `${home}/.codex/packages/standalone/current/bin/codex`,
        },
        { spec: CLI_UPDATE_SPECS.opencode, file: `${home}/.opencode/bin/opencode` },
        { spec: CLI_UPDATE_SPECS.antigravity, file: `${home}/.local/bin/agy` },
        { spec: CLI_UPDATE_SPECS.cursor, file: `${home}/.local/bin/cursor-agent` },
        {
          spec: CLI_UPDATE_SPECS.cursor,
          file: `${home}/.local/share/cursor-agent/versions/2026.12/cursor-agent`,
        },
      ];
      for (const { spec, file } of cases) {
        const res = classifyCliOwnership(spec, file, {
          platform,
          home,
          env,
          realpath: (p) => p,
          isWritable: () => true,
        });
        expect(res.ownership, `${platform}: ${file}`).toBe("user");
        expect(res.method, `${platform}: ${file}`).toBe("self");
      }
    });
  }

  it("leaves Gemini CLI standalone paths unknown (no official standalone installer)", () => {
    const res = classifyCliOwnership(CLI_UPDATE_SPECS.gemini, "/home/me/.local/bin/gemini", {
      platform: "linux",
      home: "/home/me",
      realpath: (p) => p,
      isWritable: () => true,
    });
    expect(res.ownership).toBe("unknown");
    expect(res.method).toBe("none");
  });
});
