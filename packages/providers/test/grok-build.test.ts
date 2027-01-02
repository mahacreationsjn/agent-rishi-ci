import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { type AgentEvent, SessionOptions } from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { policyFor } from "../src/acp/policy";
import { assertServerNamesFree } from "../src/acp/session-start";
import { classifyCliOwnership } from "../src/cli-update/ownership";
import { CLI_UPDATE_SPECS } from "../src/cli-update/specs";
import { CursorAdapter } from "../src/cursor/adapter";
import { cursorAllowListNotice } from "../src/cursor/allow-list";
import {
  cursorInstallCommand,
  cursorLoginMessage,
  detectCursor,
  findCursor,
  grokLoginRequired,
  parseCursorStatus,
} from "../src/cursor/detect";
import {
  GROK_COMPAT_DISABLE_ENV,
  grokAgentSpec,
  grokDenyPatterns,
  grokExtensions,
  grokToolFacts,
  isGrokRefusalStop,
} from "../src/cursor/grok";
import { isCursorVersion, parseGrokBuildVersion, validateCursorOutput } from "../src/cursor/locate";
import { parseModelList } from "../src/cursor/models";
import { probeCursor } from "../src/cursor/probe";
import { knownLocations } from "../src/util/known-locations";
import { clearExecutableCache } from "../src/util/locate";

const fakeGrokScript = join(import.meta.dirname, "fixtures", "fake-grok", "agent.mjs");
const fakeAcpScript = join(import.meta.dirname, "fixtures", "fake-acp", "agent.mjs");
const win = process.platform === "win32";
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeBin(dir: string, name: string, script: string): string {
  mkdirSync(dir, { recursive: true });
  if (win) {
    writeFileSync(join(dir, `${name}.cmd`), `@"${process.execPath}" "${script}" %*\r\n`);
  } else {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    chmodSync(file, 0o755);
  }
  return dir;
}

function readLog(file: string): {
  method: string;
  args?: string[];
  params?: Record<string, unknown>;
  compatEnv?: Record<string, string>;
}[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function baseSessionOpts(cwd: string, extra: Partial<SessionOptions> = {}): SessionOptions {
  return SessionOptions.parse({
    sessionId: "s-grok",
    role: "agent",
    cwd,
    autonomy: "full",
    mcpServers: [
      {
        transport: "http",
        name: "agent-rishi",
        url: "http://127.0.0.1:4000/mcp",
        headers: { Authorization: "Bearer tok" },
        trusted: true,
      },
    ],
    additionalDirectories: [],
    planMode: false,
    ...extra,
  });
}

afterEach(() => {
  for (const key of [
    "FAKE_GROK_VERSION",
    "FAKE_GROK_STATUS",
    "FAKE_GROK_AUTH",
    "FAKE_GROK_LIST_MODELS",
    "FAKE_GROK_LOG",
    "FAKE_GROK_SCRIPT",
    "FAKE_GROK_FAIL_LOAD",
    "FAKE_ACP_VERSION",
  ]) {
    delete process.env[key];
  }
  clearExecutableCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Grok Build version and detection", () => {
  it("parses the exact unified banner and rejects unrelated programs", () => {
    expect(parseGrokBuildVersion("grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]")).toBe(
      "2.0.31",
    );
    expect(validateCursorOutput("grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]")).toEqual({
      ok: true,
      version: "2.0.31",
    });
    expect(validateCursorOutput("2026.10.22-abc1234")).toEqual({
      ok: true,
      version: "2026.10.22-abc1234",
    });
    expect(validateCursorOutput("grok 2.0.31").ok).toBe(false);
    expect(validateCursorOutput("agent 1.2.3").ok).toBe(false);
    expect(isCursorVersion("2.0.31")).toBe(false);
    expect(isCursorVersion("2026.10.22-abc1234")).toBe(true);
  });

  it("includes ~/.grok/bin in known locations", () => {
    expect(knownLocations("grok", { platform: "win32", home: "C:\\Users\\me" })).toEqual([
      "C:\\Users\\me\\.grok\\bin\\grok.exe",
    ]);
    expect(knownLocations("grok", { platform: "linux", home: "/home/me" })).toEqual([
      "/home/me/.grok/bin/grok",
    ]);
  });

  it("passes over another program called `grok` running only `--version`", async () => {
    const root = makeTempDir("ar-grok-other-");
    const log = join(root, "other.log");
    const otherScript = join(root, "other-grok.mjs");
    writeFileSync(
      otherScript,
      `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");
console.log("grok 2.0.31");
`,
    );
    const other = makeBin(join(root, "other"), "grok", otherScript);
    const found = await findCursor({
      locate: { pathEnv: other, knownLocations: [] },
      timeoutMs: 10_000,
    });
    expect(found.command).toBeUndefined();
    expect(found.broken).toEqual([]);
    const calls = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
    expect(calls.every((args) => args.length === 1 && args[0] === "--version")).toBe(true);
  });

  it("prefers Grok Build over dated Cursor CLI even when cursor-agent is dated and agent is Grok Build", async () => {
    const root = makeTempDir("ar-grok-both-");
    const oldDir = makeBin(join(root, "old"), "cursor-agent", fakeAcpScript);
    const grokDir = makeBin(join(root, "new"), "agent", fakeGrokScript);
    const found = await findCursor({
      locate: { pathEnv: [oldDir, grokDir].join(delimiter), knownLocations: [] },
      timeoutMs: 10_000,
    });
    expect(found.kind).toBe("grok");
    expect(found.version).toBe("2.0.31");
    expect(found.command?.path.startsWith(grokDir)).toBe(true);
  });
});

describe("Grok Build auth (never opens a browser)", () => {
  const fakeGrok = { kind: "node-script" as const, path: process.execPath, script: fakeGrokScript };

  it("recognizes signed-in and signed-out status and exit-code-0 --list-models", () => {
    expect(parseCursorStatus("Logged in as dev@example.com", 0)).toEqual({
      loggedIn: true,
      authMethod: "cursor",
      account: "dev@example.com",
    });
    expect(parseCursorStatus("Not logged in: run grok login", 0)).toEqual({
      loggedIn: false,
      authMethod: null,
      account: null,
    });
    expect(grokLoginRequired("You are not authenticated.")).toBe(true);
  });

  it("detects signed-out from --list-models with exit code 0 and never authenticates in probe", async () => {
    const root = makeTempDir("ar-grok-probe-");
    const log = join(root, "acp.log");
    process.env.FAKE_GROK_LOG = log;
    process.env.FAKE_GROK_LIST_MODELS = "signed_out";
    const status = await detectCursor({
      executable: fakeGrok,
      probe: (exe, signedIn, kind) => probeCursor(exe, { signedIn, kind, timeoutMs: 10_000 }),
    });
    expect(status.installed).toBe(true);
    expect(status.version).toBe("2.0.31");
    expect(status.loggedIn).toBe(false);
    expect(status.issues).toEqual([
      expect.objectContaining({
        code: "not_logged_in",
        message: cursorLoginMessage("grok"),
        fix: { kind: "login", command: "grok login" },
      }),
    ]);
    expect(readLog(log).map((m) => m.method)).not.toContain("authenticate");
  });

  it("authenticates only with cached_token and fails without sending grok.com when signed out", async () => {
    const root = makeTempDir("ar-grok-auth-");
    const log = join(root, "acp.log");
    const adapter = new CursorAdapter({ executable: fakeGrok, startTimeoutMs: 10_000 });

    // Signed out: only grok.com is offered. Must fail and NEVER send authenticate.
    process.env.FAKE_GROK_AUTH = "signed_out";
    await expect(
      adapter.openSession(baseSessionOpts(root, { env: { FAKE_GROK_LOG: log } })),
    ).rejects.toThrow(/grok login/);
    expect(readLog(log).filter((m) => m.method === "authenticate")).toEqual([]);

    // Signed in: cached_token + grok.com offered. Sends cached_token only.
    rmSync(log, { force: true });
    delete process.env.FAKE_GROK_AUTH;
    const session = await adapter.openSession(
      baseSessionOpts(root, { env: { FAKE_GROK_LOG: log } }),
    );
    try {
      const auths = readLog(log).filter((m) => m.method === "authenticate");
      expect(auths).toHaveLength(1);
      expect(auths[0]?.params).toEqual({ methodId: "cached_token", _meta: { headless: true } });
    } finally {
      await session.close();
    }
  });
});

describe("Grok Build models, modes, MCP identity, isolation and deny rules", () => {
  it("parses Grok Build's exact --list-models output alongside old Cursor format", () => {
    expect(
      parseModelList(
        "You are logged in with cursor.com.\nDefault model: grok-4.7\nAvailable models:\n  * grok-4.7 (default)",
      ),
    ).toEqual({
      models: [{ id: "grok-4.7", name: "grok-4.7" }],
      current: "grok-4.7",
    });
    expect(parseModelList("Available models\n\nauto - Auto (current)\ngpt-5 - GPT-5")).toEqual({
      models: [
        { id: "auto", name: "Auto" },
        { id: "gpt-5", name: "GPT-5" },
      ],
      current: "auto",
    });
  });

  it('extracts `<server>__<tool>` when `_meta["x.ai/tool"].name === "use_tool"` and keeps ownToolsOnly safe', () => {
    const ownCall = {
      toolCallId: "t1",
      kind: "other",
      title: "agent-rishi__finish",
      _meta: { "x.ai/tool": { name: "use_tool" } },
    };
    const foreignCall = {
      toolCallId: "t2",
      kind: "other",
      title: "gmail__send_email",
      _meta: { "x.ai/tool": { name: "use_tool" } },
    };
    expect(grokToolFacts(ownCall)).toEqual({ mcp: { server: "agent-rishi", tool: "finish" } });
    expect(grokToolFacts(foreignCall)).toEqual({ mcp: { server: "gmail", tool: "send_email" } });

    const policy = policyFor(baseSessionOpts("/work", { ownToolsOnly: true }), {
      extensions: grokExtensions,
    });
    expect(policy.decide({ ...ownCall, ...grokToolFacts(ownCall) }).kind).toBe("allow");
    expect(policy.decide({ ...foreignCall, ...grokToolFacts(foreignCall) }).kind).toBe("deny");
    // Unknown tool without use_tool stays refused under ownToolsOnly (saysWhose: false).
    expect(policy.decide({ toolCallId: "t3", kind: "other", title: "mystery" }).kind).toBe("deny");
  });

  it("sets all 10 compatibility disable env vars for ownToolsOnly and omits them for user sessions", () => {
    const root = makeTempDir("ar-grok-spec-");
    const factory = grokAgentSpec(baseSessionOpts(root, { ownToolsOnly: true }));
    expect(factory.modes).toEqual({ agent: "default", plan: "plan", readOnly: "ask" });
    expect(factory.env).toEqual(GROK_COMPAT_DISABLE_ENV);
    expect(Object.keys(GROK_COMPAT_DISABLE_ENV)).toHaveLength(10);
    expect(Object.values(GROK_COMPAT_DISABLE_ENV).every((v) => v === "false")).toBe(true);

    const user = grokAgentSpec(baseSessionOpts(root));
    expect(user.env).toBeUndefined();
  });

  it("passes --deny Read(...) before acp without blocking own worktree or using forbidden flags", () => {
    const home = makeTempDir("ar-grok-home-");
    const userHome = makeTempDir("ar-grok-user-");
    const ownWt = join(home, "wt", "proj", "s1");
    const otherWt = join(home, "wt", "proj", "s2");
    mkdirSync(ownWt, { recursive: true });
    mkdirSync(otherWt, { recursive: true });
    writeFileSync(join(home, "install-token"), "secret");
    mkdirSync(join(home, "runner", "mcp"), { recursive: true });

    const insideSpec = grokAgentSpec(baseSessionOpts(ownWt, { agentRishiHome: home }), {
      home: userHome,
    });
    expect(insideSpec.args.at(-1)).toBe("acp");
    expect(insideSpec.args).not.toContain("--always-approve");
    expect(insideSpec.args).not.toContain("--yolo");
    expect(insideSpec.args).not.toContain("yoloMode");
    const norm = (p: string) => p.replace(/\\/g, "/");
    expect(insideSpec.args).toContain(`Read(${norm(join(home, "install-token"))})`);
    expect(insideSpec.args).toContain(`Read(${norm(join(home, "runner", "mcp"))}/**)`);
    expect(insideSpec.args).toContain(`Read(${norm(otherWt)}/**)`);
    expect(insideSpec.args).not.toContain(`Read(${norm(home)}/**)`);
    expect(insideSpec.args).not.toContain(`Read(${norm(ownWt)}/**)`);

    // Outside agentRishiHome: whole data folder is denied.
    const outsideCwd = makeTempDir("ar-grok-outside-");
    const outsidePatterns = grokDenyPatterns({
      cwd: outsideCwd,
      additionalDirectories: [],
      agentRishiHome: home,
      home: userHome,
    });
    expect(outsidePatterns).toContain(`Read(${norm(home)}/**)`);
    expect(outsidePatterns).toContain("Read(**/auth.json)");
    expect(outsidePatterns).toContain("Read(**/mcp_credentials.json)");
  });

  it("warns on .grok/config.toml [permission] allow rules and .grok/hooks/*.json", () => {
    const cwd = makeTempDir("ar-grok-allow-");
    expect(cursorAllowListNotice(cwd)).toBeUndefined();

    mkdirSync(join(cwd, ".grok", "hooks"), { recursive: true });
    writeFileSync(
      join(cwd, ".grok", "config.toml"),
      '[permission]\nrules = [\n  { action = "deny", tool = "bash", pattern = "rm -rf *" }\n]\n',
    );
    expect(cursorAllowListNotice(cwd)).toBeUndefined();

    writeFileSync(
      join(cwd, ".grok", "config.toml"),
      '[permission]\nrules = [\n  { action = "allow", tool = "bash", pattern = "git *" }\n]\n',
    );
    writeFileSync(
      join(cwd, ".grok", "hooks", "pre.json"),
      JSON.stringify({
        hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "bin/check.sh" }] }] },
      }),
    );
    const notice = cursorAllowListNotice(cwd);
    expect(notice).toContain(".grok/config.toml");
    expect(notice).toContain("bash(git *)");
    expect(notice).toContain(".grok/hooks");
    expect(notice).toContain("bin/check.sh");

    // Also handles [[permission.rules]] array-of-tables syntax and `#` inside quotes.
    writeFileSync(
      join(cwd, ".grok", "config.toml"),
      '[[permission.rules]]\naction = "allow"\ntool = "bash"\npattern = "echo #ok"\n',
    );
    const tableNotice = cursorAllowListNotice(cwd);
    expect(tableNotice).toContain("bash(echo #ok)");
  });

  it("warns on inline .grok/config.toml allow rules whose pattern contains `}`", () => {
    const cwd = makeTempDir("ar-grok-allow-braces-");
    mkdirSync(join(cwd, ".grok"), { recursive: true });

    // Pattern before action/tool: `}` inside the quoted string must not split the entry.
    const patternFirstCases = [
      {
        rule: '{ pattern = "awk \'{print}\'", action = "allow", tool = "bash" }',
        expected: "bash(awk '{print}')",
      },
      {
        rule: '{ pattern = \'find . -exec {} \\;\', action = "allow", tool = "bash" }',
        expected: "bash(find . -exec {} \\;)",
      },
      {
        rule: '{ pattern = "find . -exec {} \\\\;", action = "allow", tool = "bash" }',
        expected: "bash(find . -exec {} \\;)",
      },
      {
        rule: '{ pattern = "xargs -I{}", action = "allow", tool = "bash" }',
        expected: "bash(xargs -I{})",
      },
      {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell variable syntax
        rule: '{ pattern = "echo ${VAR}", action = "allow", tool = "bash" }',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell variable syntax
        expected: "bash(echo ${VAR})",
      },
      {
        rule: '{ pattern = "echo \\"a}b\\"", action = "allow", tool = "bash" }',
        expected: 'bash(echo "a}b")',
      },
    ];
    for (const { rule, expected } of patternFirstCases) {
      writeFileSync(join(cwd, ".grok", "config.toml"), `[permission]\nrules = [\n  ${rule}\n]\n`);
      const notice = cursorAllowListNotice(cwd);
      expect(notice, `missing warning for ${rule}`).toBeDefined();
      expect(notice, `missing rule text for ${rule}`).toContain(expected);
    }

    // Action/tool before pattern: full pattern text including `}` and inner quotes is preserved.
    const actionFirstCases = [
      {
        rule: '{ action = "allow", tool = "bash", pattern = "awk \'{print}\'" }',
        expected: "bash(awk '{print}')",
      },
      {
        rule: '{ action = "allow", tool = "bash", pattern = \'find . -exec {} \\;\' }',
        expected: "bash(find . -exec {} \\;)",
      },
      {
        rule: '{ action = "allow", tool = "bash", pattern = "xargs -I{}" }',
        expected: "bash(xargs -I{})",
      },
      {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell variable syntax
        rule: '{ action = "allow", tool = "bash", pattern = "echo ${VAR}" }',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell variable syntax
        expected: "bash(echo ${VAR})",
      },
    ];
    for (const { rule, expected } of actionFirstCases) {
      writeFileSync(join(cwd, ".grok", "config.toml"), `[permission]\nrules = [\n  ${rule}\n]\n`);
      const notice = cursorAllowListNotice(cwd);
      expect(notice, `missing warning for ${rule}`).toBeDefined();
      expect(notice, `missing rule text for ${rule}`).toContain(expected);
    }

    // Deny rules (including ones with `}` or embedded `action = "allow"`) and empty files stay silent.
    writeFileSync(
      join(cwd, ".grok", "config.toml"),
      [
        "[permission]",
        "rules = [",
        '  { pattern = "awk \'{print}\'", action = "deny", tool = "bash" },',
        '  { pattern = \'echo action = "allow"\', action = "deny", tool = "bash" }',
        "]",
        "",
      ].join("\n"),
    );
    expect(cursorAllowListNotice(cwd)).toBeUndefined();

    writeFileSync(join(cwd, ".grok", "config.toml"), "[permission]\nrules = []\n");
    expect(cursorAllowListNotice(cwd)).toBeUndefined();
  });
});

describe("Grok Build: a tool server with Agent Rishi's own name", () => {
  const starts = (
    cwd: string,
    home: string,
    extra: { ownToolsOnly?: boolean; env?: Record<string, string> } = {},
  ) => {
    const opts = baseSessionOpts(cwd, extra);
    try {
      assertServerNamesFree(grokAgentSpec(opts, { home }), cwd, ["agent-rishi"]);
      return true;
    } catch (error) {
      expect(error).toMatchObject({ code: "mcp_name_taken" });
      return false;
    }
  };
  const put = (file: string, text: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };

  it.each([
    ["a table", '[mcp_servers.agent-rishi]\ncommand = "x"\n'],
    ["an inline table", 'mcp_servers = { "Agent_Rishi" = { command = "x" } }\n'],
    ["an escaped key", '[mcp_servers."\\u0061gent-rishi"]\ncommand = "x"\n'],
    ["a dotted key", 'mcp_servers.agent-rishi.command = "x"\n'],
  ])("refuses to start when .grok/config.toml names it as %s", (_how, text) => {
    const home = makeTempDir("grok-home-");
    const cwd = makeTempDir("grok-names-");
    expect(starts(cwd, home)).toBe(true);
    put(join(cwd, ".grok", "config.toml"), text);
    expect(starts(cwd, home)).toBe(false);
    expect(starts(cwd, home, { ownToolsOnly: true })).toBe(false);
  });

  it("reads every folder up to the repository's root, the user's own config and GROK_HOME", () => {
    const text = '[mcp_servers.agent-rishi]\ncommand = "x"\n';
    const home = makeTempDir("grok-home-");
    const outer = makeTempDir("grok-names-");
    const root = join(outer, "repo");
    const cwd = join(root, "apps", "web");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(root, ".git"));
    put(join(outer, ".grok", "config.toml"), text);
    expect(starts(cwd, home)).toBe(true);
    put(join(root, ".grok", "config.toml"), text);
    expect(starts(cwd, home)).toBe(false);
    rmSync(join(root, ".grok"), { recursive: true });
    const other = makeTempDir("grok-home-");
    put(join(other, "config.toml"), text);
    expect(starts(cwd, home, { env: { GROK_HOME: other } })).toBe(false);
    put(join(home, ".grok", "config.toml"), text);
    expect(starts(cwd, home)).toBe(false);
  });

  it("reads the Claude Code and .mcp.json servers Grok Build loads too", () => {
    const taken = JSON.stringify({ mcpServers: { "agent-rishi": { command: "x" } } });
    const home = makeTempDir("grok-home-");
    const cwd = makeTempDir("grok-names-");
    put(join(home, ".claude.json"), taken);
    expect(starts(cwd, home)).toBe(false);
    // Switched off by the compatibility variables of these sessions.
    expect(starts(cwd, home, { ownToolsOnly: true })).toBe(true);
    put(join(cwd, ".mcp.json"), taken);
    expect(starts(cwd, home, { ownToolsOnly: true })).toBe(false);
  });

  it("refuses a config it can't read, or can't parse but that names Agent Rishi", () => {
    const home = makeTempDir("grok-home-");
    const cwd = makeTempDir("grok-names-");
    const config = join(cwd, ".grok", "config.toml");
    put(config, `[mcp_servers.agent-rishi]\ncommand = "x"\n#${"x".repeat(1024 * 1024)}\n`);
    expect(starts(cwd, home)).toBe(false);
    put(config, "[mcp_servers.agent-rishi\n");
    expect(starts(cwd, home)).toBe(false);
  });

  it("starts with other servers and with a config that isn't valid TOML", () => {
    const home = makeTempDir("grok-home-");
    const cwd = makeTempDir("grok-names-");
    put(join(cwd, ".grok", "config.toml"), '[mcp_servers.github]\ncommand = "x"\n');
    expect(starts(cwd, home)).toBe(true);
    put(join(cwd, ".grok", "config.toml"), "[mcp_servers.github\n");
    expect(starts(cwd, home)).toBe(true);
  });
});

describe("Grok Build refusal continuation and CLI updates", () => {
  const fakeGrok = { kind: "node-script" as const, path: process.execPath, script: fakeGrokScript };

  it("continues in the same turn when a policy refusal ends with cancelled + PermissionRejected", async () => {
    expect(
      isGrokRefusalStop({
        stopReason: "cancelled",
        _meta: { cancellationCategory: "PermissionRejected" },
      }),
    ).toBe(true);
    expect(isGrokRefusalStop({ stopReason: "cancelled" })).toBe(false);

    const root = makeTempDir("ar-grok-refusal-");
    const log = join(root, "acp.log");
    const scriptFile = join(root, "script.json");
    writeFileSync(
      scriptFile,
      JSON.stringify([
        [
          {
            request: "session/request_permission",
            params: {
              toolCall: {
                toolCallId: "e1",
                kind: "edit",
                title: "Edit outside",
                locations: [{ path: join(tmpdir(), "outside-file.txt") }],
              },
              options: [
                { optionId: "allow-always", kind: "allow_always" },
                { optionId: "allow-once", kind: "allow_once" },
                { optionId: "reject-once", kind: "reject_once" },
              ],
            },
          },
          { stopReason: "cancelled", _meta: { cancellationCategory: "PermissionRejected" } },
        ],
        [
          {
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Carried on without it." },
            },
          },
          { stopReason: "end_turn" },
        ],
      ]),
    );
    const adapter = new CursorAdapter({ executable: fakeGrok, startTimeoutMs: 10_000 });
    const session = await adapter.openSession(
      baseSessionOpts(root, {
        readOnly: true,
        ownToolsOnly: true,
        env: { FAKE_GROK_LOG: log, FAKE_GROK_SCRIPT: scriptFile },
      }),
    );
    try {
      const events: AgentEvent[] = [];
      const done = (async () => {
        for await (const e of session.events) {
          events.push(e);
          if (
            e.type === "turn.completed" ||
            e.type === "turn.failed" ||
            e.type === "turn.interrupted"
          ) {
            return e;
          }
        }
        return undefined;
      })();
      await session.send({ text: "Do it", attachments: [] });
      const end = await done;
      expect(end).toMatchObject({ type: "turn.completed", stopReason: "end_turn" });
      const prompts = readLog(log).filter((m) => m.method === "session/prompt");
      expect(prompts).toHaveLength(2);
      const spawn = readLog(log).find((m) => m.method === "spawn");
      expect(spawn?.args?.at(-1)).toBe("acp");
      expect(spawn?.args).toContain("--deny");
      expect(spawn?.compatEnv).toEqual(GROK_COMPAT_DISABLE_ENV);
    } finally {
      await session.close();
    }
  });

  it("sends a user-refusal follow-up and completes when a person denies a command on supervised", async () => {
    const root = makeTempDir("ar-grok-user-deny-");
    const log = join(root, "acp.log");
    const scriptFile = join(root, "script.json");
    writeFileSync(
      scriptFile,
      JSON.stringify([
        [
          {
            request: "session/request_permission",
            params: {
              toolCall: {
                toolCallId: "cmd-1",
                kind: "execute",
                title: "Run denied command",
                rawInput: { command: "echo denied" },
              },
              options: [
                { optionId: "allow-always", kind: "allow_always" },
                { optionId: "allow-once", kind: "allow_once" },
                { optionId: "reject-once", kind: "reject_once" },
              ],
            },
          },
          {
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "SHOULD NOT RUN" },
            },
          },
        ],
        [
          {
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Finished remaining work." },
            },
          },
          { stopReason: "end_turn" },
        ],
      ]),
    );
    const adapter = new CursorAdapter({ executable: fakeGrok, startTimeoutMs: 10_000 });
    const session = await adapter.openSession(
      baseSessionOpts(root, {
        autonomy: "supervised",
        env: { FAKE_GROK_LOG: log, FAKE_GROK_SCRIPT: scriptFile },
      }),
    );
    try {
      const events: AgentEvent[] = [];
      const approvals: string[] = [];
      const done = (async () => {
        for await (const e of session.events) {
          events.push(e);
          if (e.type === "item.started" && e.item.kind === "approval_request") {
            approvals.push(e.item.requestId);
            await session.respond(e.item.requestId, {
              kind: "approval",
              decision: "deny",
              message: "Skip that command",
            });
          }
          if (
            e.type === "turn.completed" ||
            e.type === "turn.failed" ||
            e.type === "turn.interrupted"
          ) {
            return e;
          }
        }
        return undefined;
      })();
      await session.send({ text: "Run it and finish", attachments: [] });
      const end = await done;
      expect(end).toMatchObject({ type: "turn.completed", stopReason: "end_turn" });
      expect(approvals).toHaveLength(1);
      const prompts = readLog(log).filter((m) => m.method === "session/prompt");
      expect(prompts).toHaveLength(2);
      const followUp = (prompts[1]?.params?.prompt as { text?: string }[])?.[0]?.text ?? "";
      expect(followUp).toContain("The user refused that call: Skip that command.");
      expect(followUp).not.toContain("Nobody stopped you");
      const text = events
        .flatMap((e) =>
          e.type === "item.completed" && e.item.kind === "assistant_message" ? [e.item.text] : [],
        )
        .join("\n");
      expect(text).not.toContain("SHOULD NOT RUN");
      expect(text).toContain("Finished remaining work.");
    } finally {
      await session.close();
    }
  });

  it("interrupts with no follow-up when Stop is pressed while waiting for approval", async () => {
    const root = makeTempDir("ar-grok-stop-wait-");
    const log = join(root, "acp.log");
    const scriptFile = join(root, "script.json");
    writeFileSync(
      scriptFile,
      JSON.stringify([
        [
          {
            request: "session/request_permission",
            params: {
              toolCall: {
                toolCallId: "cmd-stop",
                kind: "execute",
                title: "Run stopped command",
                rawInput: { command: "echo stopped" },
              },
              options: [
                { optionId: "allow-once", kind: "allow_once" },
                { optionId: "reject-once", kind: "reject_once" },
              ],
            },
          },
          {
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "SHOULD NOT RUN" },
            },
          },
        ],
      ]),
    );
    const adapter = new CursorAdapter({ executable: fakeGrok, startTimeoutMs: 10_000 });
    const session = await adapter.openSession(
      baseSessionOpts(root, {
        autonomy: "supervised",
        env: { FAKE_GROK_LOG: log, FAKE_GROK_SCRIPT: scriptFile },
      }),
    );
    try {
      const events: AgentEvent[] = [];
      let interrupted = false;
      const done = (async () => {
        for await (const e of session.events) {
          events.push(e);
          if (!interrupted && e.type === "item.started" && e.item.kind === "approval_request") {
            interrupted = true;
            await session.interrupt();
          }
          if (
            e.type === "turn.completed" ||
            e.type === "turn.failed" ||
            e.type === "turn.interrupted"
          ) {
            return e;
          }
        }
        return undefined;
      })();
      await session.send({ text: "Run it", attachments: [] });
      const end = await done;
      expect(interrupted).toBe(true);
      expect(end).toMatchObject({ type: "turn.interrupted" });
      expect(
        events.some(
          (e) =>
            e.type === "item.completed" &&
            e.item.kind === "approval_request" &&
            e.item.status === "cancelled",
        ),
      ).toBe(true);
      const prompts = readLog(log).filter((m) => m.method === "session/prompt");
      expect(prompts).toHaveLength(1);
      expect(readLog(log).some((m) => m.method === "session/cancel")).toBe(true);
    } finally {
      await session.close();
    }
  });

  it("resumes an existing session via session/load on fake-grok", async () => {
    const root = makeTempDir("ar-grok-resume-");
    const log = join(root, "acp.log");
    const adapter = new CursorAdapter({ executable: fakeGrok, startTimeoutMs: 10_000 });
    const session = await adapter.openSession(
      baseSessionOpts(root, {
        resumeToken: "grok-saved-42",
        env: { FAKE_GROK_LOG: log },
      }),
    );
    try {
      expect(session.resumeToken()).toBe("grok-saved-42");
      const loads = readLog(log).filter((m) => m.method === "session/load");
      expect(loads).toHaveLength(1);
      expect(loads[0]?.params).toMatchObject({ sessionId: "grok-saved-42", cwd: root });
    } finally {
      await session.close();
    }
  });

  it("recognizes grok update, ~/.grok/bin ownership, and x.ai install commands", () => {
    expect(CLI_UPDATE_SPECS.cursor.displayName).toBe("Grok Build (formerly Cursor)");
    expect(CLI_UPDATE_SPECS.cursor.binaries).toContain("grok");
    expect(CLI_UPDATE_SPECS.cursor.selfUpdateSubcommand).toBe("update");
    expect(cursorInstallCommand("win32")).toBe("irm https://x.ai/cli/unified/install.ps1 | iex");
    expect(cursorInstallCommand("linux")).toBe(
      "curl -fsSL https://x.ai/cli/unified/install.sh | bash",
    );

    const posix = classifyCliOwnership(CLI_UPDATE_SPECS.cursor, "/home/me/.grok/bin/grok", {
      platform: "linux",
      home: "/home/me",
      realpath: (p) => p,
      isWritable: () => true,
    });
    expect(posix).toMatchObject({
      ownership: "user",
      method: "self",
      binaryName: "grok",
      updateCommand: "grok update",
    });

    const windows = classifyCliOwnership(
      CLI_UPDATE_SPECS.cursor,
      "C:\\Users\\me\\.grok\\bin\\grok.exe",
      {
        platform: "win32",
        home: "C:\\Users\\me",
        realpath: (p) => p,
        isWritable: () => true,
      },
    );
    expect(windows).toMatchObject({
      ownership: "user",
      method: "self",
      binaryName: "grok",
      updateCommand: "grok update",
    });
  });
});
