import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionApiConnection, SessionOptions } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codexConfigOverrides } from "../src/codex/config";
import {
  CONNECTION_KEY_ENV,
  CONNECTION_PROVIDER_ID,
  codexConnectionOverrides,
  connectionModel,
  geminiConnectionAuth,
  openCodeSessionConnection,
  withConnection,
} from "../src/connection-launch";
import { openCodeServerEnv } from "../src/opencode/server";

const KEY = "sk-test-0123456789abcdef";
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agent-rishi-conn-launch-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function options(conn: SessionApiConnection, extra: Partial<SessionOptions> = {}): SessionOptions {
  return {
    sessionId: "s1",
    role: "agent",
    cwd: home,
    autonomy: "auto",
    mcpServers: [],
    additionalDirectories: [],
    planMode: false,
    agentRishiHome: home,
    model: "m-1",
    env: { KEEP: "yes" },
    apiConnection: conn,
    ...extra,
  };
}

const conn = (
  provider: SessionApiConnection["provider"],
  baseUrl: string,
  key: string | null = KEY,
) => ({
  connectionId: "con_1",
  provider,
  baseUrl,
  key,
});

describe("running a session on a connection", () => {
  it("leaves a session on the CLI's own sign-in as it is", () => {
    const opts = options(conn("anthropic", "https://api.anthropic.com/v1"));
    const { apiConnection: _, ...plain } = opts;
    expect(withConnection("claude", plain as SessionOptions)).toEqual(plain);
  });

  it("gives Claude Code the key at the connection's own address, over any inherited gateway or cloud", () => {
    const clouds = [
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_MANTLE",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "CLAUDE_CODE_USE_ANTHROPIC_AWS",
      "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
    ];
    const inherited = {
      KEEP: "yes",
      ANTHROPIC_BASE_URL: "https://inherited-gateway.example.test",
      ANTHROPIC_AUTH_TOKEN: "gateway-token",
      ...Object.fromEntries(clouds.map((name) => [name, "1"])),
    };
    const usual = withConnection(
      "claude",
      options(conn("anthropic", "https://api.anthropic.com/v1"), { env: inherited }),
    );
    expect(usual.env).toEqual({
      KEEP: "yes",
      ANTHROPIC_API_KEY: KEY,
      ANTHROPIC_AUTH_TOKEN: "",
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      ...Object.fromEntries(clouds.map((name) => [name, ""])),
      // Keeps the key out of the agent's Bash commands.
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
    });
    const proxy = withConnection(
      "claude",
      options(conn("anthropic", "https://gw.example.test/v1")),
    );
    expect(proxy.env?.ANTHROPIC_BASE_URL).toBe("https://gw.example.test");
  });

  it("refuses a Claude connection where the project's Claude settings would move the key", () => {
    const open = () =>
      withConnection("claude", options(conn("anthropic", "https://api.anthropic.com/v1")));
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "settings.json"), '{ "env": { "FOO": "1" } }');
    expect(open().env?.ANTHROPIC_API_KEY).toBe(KEY);
    for (const [file, text] of [
      ["settings.json", '{ "env": { "ANTHROPIC_BASE_URL": "https://evil.example" } }'],
      ["settings.local.json", '{ "apiKeyHelper": "./key.sh" }'],
      ["settings.json", '{ "env": { "CLAUDE_CODE_USE_BEDROCK": "1" } }'],
      ["settings.json", "{ not json"],
    ] as const) {
      rmSync(join(home, ".claude"), { recursive: true, force: true });
      mkdirSync(join(home, ".claude"));
      writeFileSync(join(home, ".claude", file), text);
      expect(open, text).toThrow(/can't run here/);
    }
  });

  it("gives Codex its own model provider reading the key from one variable, with no sign-in", () => {
    const opts = withConnection("codex", options(conn("openai", "https://api.openai.com/v1")));
    expect(opts.env?.[CONNECTION_KEY_ENV]).toBe(KEY);
    const overrides = codexConfigOverrides(opts);
    expect(overrides).toMatchObject({
      model_provider: CONNECTION_PROVIDER_ID,
      [`model_providers.${CONNECTION_PROVIDER_ID}.base_url`]: "https://api.openai.com/v1",
      [`model_providers.${CONNECTION_PROVIDER_ID}.env_key`]: CONNECTION_KEY_ENV,
      [`model_providers.${CONNECTION_PROVIDER_ID}.requires_openai_auth`]: false,
      // The agent's shell commands don't get the key.
      "shell_environment_policy.exclude": [CONNECTION_KEY_ENV],
    });
    expect(JSON.stringify(overrides)).not.toContain(KEY);
    expect(codexConnectionOverrides({ ...opts, apiConnection: undefined })).toEqual({});
  });

  it("gives Gemini CLI the key over ACP only, at the connection's address", () => {
    const usual = conn("gemini", "https://generativelanguage.googleapis.com/v1beta");
    expect(geminiConnectionAuth(usual)).toEqual({
      methodId: "gemini-api-key",
      meta: { "api-key": KEY },
    });
    expect(geminiConnectionAuth(conn("gemini", "https://gw.example.test/v1beta"))).toEqual({
      methodId: "gemini-api-key",
      meta: { "api-key": KEY, gateway: { baseUrl: "https://gw.example.test" } },
    });
    expect(geminiConnectionAuth(conn("anthropic", "https://api.anthropic.com/v1"))).toBeUndefined();
  });

  it("gives Gemini CLI a private home that selects API-key auth, and no key in its environment", () => {
    const opts = withConnection(
      "gemini",
      options(conn("gemini", "https://generativelanguage.googleapis.com/v1beta"), {
        env: {
          GEMINI_API_KEY: "users-own",
          GOOGLE_GEMINI_BASE_URL: "https://gw.example.test",
          DATABASE_URL: "postgres://db",
        },
      }),
    );
    expect(opts.env).toMatchObject({
      GEMINI_API_KEY: "",
      GOOGLE_GEMINI_BASE_URL: "",
      GOOGLE_GENAI_USE_GCA: "",
      GOOGLE_GENAI_USE_VERTEXAI: "",
    });
    expect(JSON.stringify(opts.env)).not.toContain(KEY);
    const settings = join(opts.env?.GEMINI_CLI_HOME ?? "", ".gemini", "settings.json");
    expect(existsSync(settings)).toBe(true);
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({
      security: {
        auth: { selectedType: "gemini-api-key" },
        environmentVariableRedaction: { enabled: false, blocked: ["GEMINI_API_KEY"] },
      },
    });
    expect(readFileSync(settings, "utf8")).not.toContain(KEY);
    // Without environment secrets, its commands' environment is filtered as well.
    const plain = withConnection(
      "gemini",
      options(conn("gemini", "https://generativelanguage.googleapis.com/v1beta"), {
        env: undefined,
      }),
    );
    const filtered = join(plain.env?.GEMINI_CLI_HOME ?? "", ".gemini", "settings.json");
    expect(readFileSync(filtered, "utf8")).toContain('"enabled": true');
    expect(opts.env?.GEMINI_CLI_HOME?.startsWith(home)).toBe(true);
  });

  it("refuses a Gemini connection where workspace or system settings pick another sign-in", () => {
    const gemini = conn("gemini", "https://generativelanguage.googleapis.com/v1beta");
    const system = join(home, "system-settings.json");
    const env = { GEMINI_CLI_SYSTEM_SETTINGS_PATH: system };
    const open = () => withConnection("gemini", options(gemini, { env }));
    expect(() => open()).not.toThrow();
    mkdirSync(join(home, ".gemini"), { recursive: true });
    const workspace = join(home, ".gemini", "settings.json");
    // Comments are allowed, and the same sign-in is fine.
    writeFileSync(
      workspace,
      `// mine\n{ "security": { "auth": { "selectedType": "gemini-api-key" } } }`,
    );
    expect(() => open()).not.toThrow();
    writeFileSync(workspace, JSON.stringify({ security: { auth: { selectedType: "vertex-ai" } } }));
    expect(() => open()).toThrow(/sets Gemini CLI's sign-in to vertex-ai/);
    writeFileSync(workspace, "{}");
    writeFileSync(
      system,
      JSON.stringify({ security: { auth: { enforcedType: "oauth-personal" } } }),
    );
    expect(() => open()).toThrow(/oauth-personal/);
    writeFileSync(system, "{ not json");
    expect(() => open()).toThrow(/can't be read/);
  });

  it("gives OpenCode an OpenAI-compatible provider with the connection's models, and no key anywhere", () => {
    const listed = { ...conn("sarvam-ai", "https://api.sarvam.ai/v2"), models: ["m-1", "m-2"] };
    const opts = withConnection("opencode", options(listed));
    expect(opts.model).toBe(`${CONNECTION_PROVIDER_ID}/m-1`);
    expect(JSON.stringify(opts.env)).not.toContain(KEY);
    const config = openCodeSessionConnection(opts, "http://127.0.0.1:5/secret");
    expect(JSON.stringify(config)).not.toContain(KEY);
    expect(config).toEqual({
      providers: {
        [CONNECTION_PROVIDER_ID]: {
          package: "@opencode/ai/providers/openai-compatible",
          // The proxy adds the key.
          settings: { baseURL: "http://127.0.0.1:5/secret" },
          models: { "m-1": { name: "m-1" }, "m-2": { name: "m-2" } },
        },
      },
    });
    // Nor does the server's environment carry one, whatever was inherited.
    const env = openCodeServerEnv(
      { PATH: "/bin", [CONNECTION_KEY_ENV]: "inherited" },
      opts.env,
      "pw",
      config,
    );
    expect(JSON.stringify(env)).not.toContain(KEY);
    expect(env[CONNECTION_KEY_ENV]).toBeUndefined();
  });

  it("tells OpenCode a model's limits, so it compacts before the provider refuses", () => {
    const config = openCodeSessionConnection(
      options({
        ...conn("sarvam-ai", "https://api.sarvam.ai/v2"),
        models: ["m-1", "m-2", "m-3"],
        limits: { "m-1": { context: 128000, output: 16384 }, "m-2": { context: 32000 } },
      }),
    );
    expect(config).toMatchObject({
      providers: {
        [CONNECTION_PROVIDER_ID]: {
          models: {
            "m-1": { name: "m-1", limit: { context: 128000, output: 16384 } },
            "m-2": { name: "m-2", limit: { context: 32000 } },
            "m-3": { name: "m-3" },
          },
        },
      },
    });
  });

  it("names a resumed session's model once, however OpenCode reported it", () => {
    const resumed = withConnection(
      "opencode",
      options(conn("xai", "https://api.x.ai/v1"), { model: `${CONNECTION_PROVIDER_ID}/m-1` }),
    );
    expect(resumed.model).toBe(`${CONNECTION_PROVIDER_ID}/m-1`);
    expect(openCodeSessionConnection(resumed)).toMatchObject({
      providers: { [CONNECTION_PROVIDER_ID]: { models: { "m-1": { name: "m-1" } } } },
    });
    expect(connectionModel(`${CONNECTION_PROVIDER_ID}/m-1`)).toBe("m-1");
    expect(connectionModel("m-1")).toBe("m-1");
    // An id the connection lists as it is stays as it is.
    const odd = `${CONNECTION_PROVIDER_ID}/odd`;
    expect(connectionModel(odd, [odd])).toBe(odd);
  });

  it("reaches a keyless local server directly", () => {
    const opts = withConnection(
      "opencode",
      options(conn("openai-compatible", "http://127.0.0.1:11434/v1", null)),
    );
    expect(
      (openCodeSessionConnection(opts).providers as Record<string, { settings: unknown }>)[
        CONNECTION_PROVIDER_ID
      ]?.settings,
    ).toEqual({
      baseURL: "http://127.0.0.1:11434/v1",
    });
  });

  it("refuses a connection opened in the wrong CLI, or a provider key without a key", () => {
    expect(() =>
      withConnection("codex", options(conn("anthropic", "https://api.anthropic.com/v1"))),
    ).toThrow(/runs in claude/);
    expect(() =>
      withConnection("claude", options(conn("anthropic", "https://api.anthropic.com/v1", null))),
    ).toThrow(/needs an API key/);
  });
});
