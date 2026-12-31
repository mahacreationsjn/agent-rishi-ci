import type { ProviderStatus } from "@agent-rishi/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLI_UPDATE_SPECS,
  checkCliLatestVersion,
  classifyCliOwnership,
  classifyPostUpdate,
  clearSelfUpdateHelpCache,
  compareCliVersions,
  confirmSelfUpdate,
  executeCliUpdate,
  helpListsSubcommand,
  isExactSemver,
  isNewerCliVersion,
} from "../src";

function makeStatus(overrides: Partial<ProviderStatus> = {}): ProviderStatus {
  return {
    providerId: "codex",
    installed: true,
    version: "0.162.0",
    executablePath: "/home/user/.codex/packages/standalone/current/bin/codex",
    loggedIn: true,
    authMethod: "chatgpt",
    account: null,
    loginExpiresAt: null,
    supported: true,
    issues: [],
    checkedAt: "2026-12-31T09:00:00.000Z",
    ...overrides,
  };
}

describe("cli-update version helpers", () => {
  it("validates exact semver strictly", () => {
    expect(isExactSemver("1.2.3")).toBe(true);
    expect(isExactSemver("0.162.0-beta.1")).toBe(true);
    expect(isExactSemver("^1.2.3")).toBe(false);
    expect(isExactSemver("latest")).toBe(false);
    expect(isExactSemver("1.2.3; rm -rf /")).toBe(false);
  });

  it("compares semver and Cursor dated builds", () => {
    expect(compareCliVersions("0.162.0", "0.160.0")).toBeGreaterThan(0);
    expect(compareCliVersions("0.160.0", "0.160.0")).toBe(0);
    expect(compareCliVersions("2026.11.01-aaaa111", "2026.10.22-bbbb222")).toBeGreaterThan(0);
    expect(compareCliVersions("2026.10.22-aaaa111", "2026.10.22-bbbb222")).toBe(0);
    expect(isNewerCliVersion("2.0.0", "1.9.9")).toBe(true);
    expect(isNewerCliVersion("1.9.9", "1.9.9")).toBe(false);
  });
});

describe("classifyCliOwnership", () => {
  it("classifies writable npm global installs as user/npm with rollback", () => {
    const res = classifyCliOwnership(
      CLI_UPDATE_SPECS.codex,
      "/home/user/.npm-global/lib/node_modules/@openai/codex/bin/codex.js",
      {
        platform: "linux",
        home: "/home/user",
        realpath: (p) => p,
        isWritable: () => true,
      },
    );
    expect(res.ownership).toBe("user");
    expect(res.method).toBe("npm");
    expect(res.canRollback).toBe(true);
    expect(res.updateCommand).toBe("npm install -g @openai/codex@latest");
  });

  it("classifies standalone Codex as user/self using codex update", () => {
    const res = classifyCliOwnership(
      CLI_UPDATE_SPECS.codex,
      "/home/user/.codex/packages/standalone/current/bin/codex",
      {
        platform: "linux",
        home: "/home/user",
        env: { CODEX_HOME: "/home/user/.codex" },
        realpath: (p) => p,
        isWritable: () => true,
      },
    );
    expect(res.ownership).toBe("user");
    expect(res.method).toBe("self");
    expect(res.canRollback).toBe(false);
    expect(res.updateCommand).toBe("codex update");
  });

  it("classifies Homebrew symlinks as system and reports brew upgrade", () => {
    const res = classifyCliOwnership(CLI_UPDATE_SPECS.gemini, "/opt/homebrew/bin/gemini", {
      platform: "darwin",
      home: "/Users/me",
      realpath: () => "/opt/homebrew/Cellar/gemini-cli/0.68.0/bin/gemini",
      isWritable: () => true,
    });
    expect(res.ownership).toBe("system");
    expect(res.method).toBe("none");
    expect(res.updateCommand).toBe("brew upgrade gemini-cli");
  });

  it("classifies /usr/bin, non-writable dirs, and Program Files as system", () => {
    const usrBin = classifyCliOwnership(CLI_UPDATE_SPECS.claude, "/usr/bin/claude", {
      platform: "linux",
      home: "/home/user",
      realpath: (p) => p,
      isWritable: () => true,
    });
    expect(usrBin.ownership).toBe("system");

    const nonWritable = classifyCliOwnership(
      CLI_UPDATE_SPECS.codex,
      "/opt/shared/node_modules/@openai/codex/bin/codex.js",
      {
        platform: "linux",
        home: "/home/user",
        realpath: (p) => p,
        isWritable: () => false,
      },
    );
    expect(nonWritable.ownership).toBe("system");

    const progFiles = classifyCliOwnership(
      CLI_UPDATE_SPECS.claude,
      "C:\\Program Files\\Claude\\claude.exe",
      {
        platform: "win32",
        home: "C:\\Users\\me",
        env: { ProgramFiles: "C:\\Program Files" },
        realpath: (p) => p,
        isWritable: () => true,
      },
    );
    expect(progFiles.ownership).toBe("system");
  });

  it("classifies unrecognized installer locations as unknown (report-only)", () => {
    const res = classifyCliOwnership(CLI_UPDATE_SPECS.codex, "/home/user/custom/bin/codex", {
      platform: "linux",
      home: "/home/user",
      realpath: (p) => p,
      isWritable: () => true,
    });
    expect(res.ownership).toBe("unknown");
    expect(res.method).toBe("none");
    expect(res.updateCommand).toBeNull();
  });

  it("uses cursor-agent when invoked under that name", () => {
    const res = classifyCliOwnership(
      CLI_UPDATE_SPECS.cursor,
      "/home/user/.local/bin/cursor-agent",
      {
        platform: "linux",
        home: "/home/user",
        realpath: (p) => p,
        isWritable: () => true,
      },
    );
    expect(res.ownership).toBe("user");
    expect(res.method).toBe("self");
    expect(res.updateCommand).toBe("cursor-agent update");
  });
});

describe("confirmSelfUpdate", () => {
  afterEach(() => clearSelfUpdateHelpCache());

  it("matches subcommands cleanly and ignores unrelated prose", () => {
    expect(helpListsSubcommand("Commands:\n  update  Update Codex\n", "update")).toBe(true);
    expect(helpListsSubcommand("Usage: opencode upgrade [options]", "upgrade")).toBe(true);
    expect(helpListsSubcommand("Run npm install to update packages later.", "update")).toBe(false);
  });

  it("confirms via --help and caches per executable fingerprint", async () => {
    const run = vi.fn().mockResolvedValue({
      code: 0,
      stdout: "Commands:\n  update  Update to latest version\n",
      stderr: "",
      timedOut: false,
    });
    const exe = { kind: "native" as const, path: "/home/user/.local/bin/codex" };
    expect(await confirmSelfUpdate(exe, "update", { run, fingerprint: () => "fp-1" })).toBe(true);
    expect(await confirmSelfUpdate(exe, "update", { run, fingerprint: () => "fp-1" })).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("returns false when update subcommand is missing from help", async () => {
    const run = vi.fn().mockResolvedValue({
      code: 0,
      stdout: "Commands:\n  login  Sign in\n  status  Show status\n",
      stderr: "",
      timedOut: false,
    });
    const exe = { kind: "native" as const, path: "/home/user/.local/bin/codex" };
    expect(await confirmSelfUpdate(exe, "update", { run, fingerprint: () => "fp-2" })).toBe(false);
  });
});

describe("checkCliLatestVersion", () => {
  it("returns latest version from a scripted registry", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ latest: "0.165.0" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const res = await checkCliLatestVersion("@openai/codex", {
      registry: "http://127.0.0.1:9999",
      fetch: fetchMock,
    });
    expect(res).toEqual({ latest: "0.165.0", error: null });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:9999/-/package/@openai%2fcodex/dist-tags",
      expect.anything(),
    );
  });

  it("fails quietly when offline or receiving bad responses", async () => {
    const offline = await checkCliLatestVersion("@openai/codex", {
      registry: "http://127.0.0.1:9999",
      fetch: vi.fn().mockRejectedValue(new Error("ECONNREFUSED")),
    });
    expect(offline.latest).toBeNull();
    expect(offline.error).toContain("ECONNREFUSED");

    const bad = await checkCliLatestVersion("@openai/codex", {
      registry: "http://127.0.0.1:9999",
      fetch: vi.fn().mockResolvedValue(new Response(JSON.stringify({}), { status: 200 })),
    });
    expect(bad.latest).toBeNull();
    expect(bad.error).toContain("no latest version");
  });
});

describe("executeCliUpdate", () => {
  it("rejects non-exact semver strings for npm pinning", async () => {
    const res = await executeCliUpdate({
      spec: CLI_UPDATE_SPECS.codex,
      method: "npm",
      exe: { kind: "native", path: "/usr/local/bin/codex" },
      version: "0.162.0 && whoami",
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("Refused invalid version");
  });

  it("runs fixed npm args and detects file-lock errors", async () => {
    const runNpm = vi.fn().mockRejectedValue(new Error("EBUSY: resource busy or locked"));
    const res = await executeCliUpdate({
      spec: CLI_UPDATE_SPECS.codex,
      method: "npm",
      exe: { kind: "native", path: "/home/user/.npm-global/bin/codex" },
      version: "0.162.0",
      resolveNpm: () => ({ kind: "native", path: "/usr/bin/npm" }),
      runNpm,
    });
    expect(res.ok).toBe(false);
    expect(res.locked).toBe(true);
    expect(runNpm).toHaveBeenCalledWith(
      { kind: "native", path: "/usr/bin/npm" },
      ["install", "-g", "@openai/codex@0.162.0", "--no-audit", "--no-fund"],
      expect.anything(),
    );
  });

  it("runs confirmed self-update subcommand and reports timeout", async () => {
    const runCommand = vi.fn().mockResolvedValue({
      code: null,
      stdout: "",
      stderr: "",
      timedOut: true,
    });
    const res = await executeCliUpdate({
      spec: CLI_UPDATE_SPECS.codex,
      method: "self",
      exe: { kind: "native", path: "/home/user/.local/bin/codex" },
      timeoutMs: 1000,
      runCommand,
    });
    expect(res.ok).toBe(false);
    expect(res.timedOut).toBe(true);
    expect(runCommand).toHaveBeenCalledWith(
      { kind: "native", path: "/home/user/.local/bin/codex" },
      ["update"],
      expect.objectContaining({ timeoutMs: 1000 }),
    );
  });
});

describe("classifyPostUpdate", () => {
  it("marks proven-broken results strictly", () => {
    const prev = makeStatus({ version: "0.160.0", loggedIn: true });

    const missing = classifyPostUpdate({
      displayName: "Codex",
      previousStatus: prev,
      nextStatus: makeStatus({ installed: false, version: null }),
      modelsOk: false,
    });
    expect(missing.ok).toBe(false);
    expect(missing.proof).toBe("broken");

    const noVersion = classifyPostUpdate({
      displayName: "Codex",
      previousStatus: prev,
      nextStatus: makeStatus({ version: null }),
      modelsOk: true,
    });
    expect(noVersion.proof).toBe("broken");

    const signedOut = classifyPostUpdate({
      displayName: "Codex",
      previousStatus: prev,
      nextStatus: makeStatus({ loggedIn: false }),
      modelsOk: true,
    });
    expect(signedOut.proof).toBe("broken");
  });

  it("marks network, timeout, usage-limit, and unknown-auth checks as inconclusive", () => {
    const prev = makeStatus({ version: "0.160.0", loggedIn: true });

    const unknownAuth = classifyPostUpdate({
      displayName: "Codex",
      previousStatus: prev,
      nextStatus: makeStatus({
        loggedIn: null,
        issues: [{ code: "detect_failed", message: "ETIMEDOUT reaching auth service" }],
      }),
      modelsOk: true,
    });
    expect(unknownAuth.ok).toBe(false);
    expect(unknownAuth.proof).toBe("inconclusive");

    const rateLimitedModels = classifyPostUpdate({
      displayName: "Codex",
      previousStatus: prev,
      nextStatus: makeStatus({ loggedIn: true }),
      modelsOk: false,
      modelsError: "usage limit exceeded (429)",
    });
    expect(rateLimitedModels.ok).toBe(false);
    expect(rateLimitedModels.proof).toBe("inconclusive");

    const ok = classifyPostUpdate({
      displayName: "Codex",
      previousStatus: prev,
      nextStatus: makeStatus({ loggedIn: true }),
      modelsOk: true,
    });
    expect(ok.ok).toBe(true);
    expect(ok.proof).toBeUndefined();
  });
});
