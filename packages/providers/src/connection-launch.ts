import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  connectionHarness,
  type SessionApiConnection,
  type SessionOptions,
} from "@agent-rishi/contracts";
import { ProviderSessionError } from "./adapter";
import { assertClaudeEndpointPinned } from "./claude/connection-pin";
import { writeFileDurably } from "./util/durable-file";

/**
 * Running a session on an API-key connection (`docs/foundation.md` §4.2) instead of its CLI's
 * own sign-in. The key reaches this session's CLI only; the CLI's own login, config and
 * credential stores are never written. Every launch pins the connection's address and switches
 * off whatever inherited setting would pick another account or endpoint:
 *
 * - Claude Code: `ANTHROPIC_API_KEY` and the connection's `ANTHROPIC_BASE_URL`, with competing
 *   auth (a gateway token, a cloud provider) switched off.
 * - Codex: a model provider of the thread's own (`codexConnectionOverrides`) whose `env_key`
 *   names `CONNECTION_KEY_ENV`, so no `account/login` runs and `~/.codex/auth.json` is untouched.
 * - Gemini CLI: ACP's `authenticate` with the key in its `_meta` (`geminiConnectionAuth`), in a
 *   private `GEMINI_CLI_HOME`, so the user's Google sign-in in `~/.gemini` stays as it is.
 * - OpenCode: an OpenAI-compatible provider in the inline config (`openCodeSessionConnection`)
 *   pointed at a loopback proxy that adds the key (`opencode/connection-proxy.ts`), and the
 *   session's model under that provider.
 *
 * The CLI uses the key; the agent's own commands must not see it, or the model would (§3.4):
 *
 * - Claude Code: `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` drops `ANTHROPIC_API_KEY` (and the other
 *   credentials it recognises) from Bash, hooks and stdio MCP servers.
 * - Codex: `shell_environment_policy.exclude` names `CONNECTION_KEY_ENV` for the thread; its
 *   stdio MCP servers get only the variables Codex passes them by default.
 * - Gemini CLI and OpenCode: the key is never in their environment or config, so nothing they
 *   start can inherit it.
 */

/** The variable that carries a connection's key to Codex. */
export const CONNECTION_KEY_ENV = "RISHI_CONNECTION_KEY";
/** The provider id a connection session's model is under, in Codex and OpenCode. */
export const CONNECTION_PROVIDER_ID = "rishi-connection";

/**
 * Claude Code's switches to a cloud provider (Bedrock and its Mantle endpoint, Vertex AI,
 * Foundry, Claude on AWS or Google Cloud): any of them outranks an API key.
 */
const CLAUDE_CLOUD_SWITCHES = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
] as const;

/**
 * The connection's own model id for `model`, which may be the one OpenCode names it by
 * (`rishi-connection/<id>`) and reports back. An id the connection lists as it is wins, so a
 * listed id that happens to start with the prefix is kept.
 */
export function connectionModel(
  model: string | undefined,
  listed: readonly string[] = [],
): string | undefined {
  if (!model || listed.includes(model)) return model;
  const prefix = `${CONNECTION_PROVIDER_ID}/`;
  return model.startsWith(prefix) ? model.slice(prefix.length) : model;
}

/** OpenCode's name for a connection's model: under the connection's own provider. */
export function openCodeConnectionModel(model: string): string {
  return `${CONNECTION_PROVIDER_ID}/${model}`;
}

/** Options with the session's connection applied for `providerId`; unchanged without one. */
export function withConnection(providerId: string, opts: SessionOptions): SessionOptions {
  const conn = opts.apiConnection;
  if (!conn) return opts;
  const harness = connectionHarness(conn.provider);
  if (harness !== providerId) {
    throw new ProviderSessionError(
      "connection_mismatch",
      `This connection runs in ${harness}, not ${providerId}`,
      "setup",
    );
  }
  const env: Record<string, string> = { ...opts.env };
  const key = conn.key;
  switch (harness) {
    case "claude":
      if (!key) throw missingKey();
      assertClaudeEndpointPinned(opts.cwd);
      env.ANTHROPIC_API_KEY = key;
      // A gateway token outranks the key; an empty one is no token.
      env.ANTHROPIC_AUTH_TOKEN = "";
      // Keeps the key out of the agent's Bash commands, hooks and stdio MCP servers.
      env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = "1";
      // Always the connection's own address: one the runner inherited (a gateway) would
      // otherwise get the key.
      env.ANTHROPIC_BASE_URL = conn.baseUrl.replace(/\/v1\/?$/, "");
      // A cloud provider chosen in the environment outranks any key; empty ones are off.
      for (const name of CLAUDE_CLOUD_SWITCHES) env[name] = "";
      return { ...opts, env };
    case "codex":
      if (!key) throw missingKey();
      env[CONNECTION_KEY_ENV] = key;
      return { ...opts, env };
    case "gemini": {
      // The key goes in ACP's `authenticate` (`geminiConnectionAuth`), never the environment.
      if (!key) throw missingKey();
      assertGeminiAuthPinned(opts.cwd, opts.env);
      env.GEMINI_CLI_HOME = geminiHome(opts);
      // Nothing inherited picks another account or address: these are off when empty.
      env.GEMINI_API_KEY = "";
      env.GOOGLE_GENAI_USE_GCA = "";
      env.GOOGLE_GENAI_USE_VERTEXAI = "";
      env.GOOGLE_GEMINI_BASE_URL = "";
      return { ...opts, env };
    }
    case "opencode": {
      // The OpenCode session adds the provider (and the key's proxy) to its own config.
      const model = connectionModel(opts.model ?? undefined, conn.models);
      return { ...opts, ...(model ? { model: openCodeConnectionModel(model) } : {}) };
    }
  }
}

function missingKey(): ProviderSessionError {
  return new ProviderSessionError(
    "connection_key_missing",
    "This connection needs an API key, and none was given",
    "auth",
  );
}

/**
 * Codex's config overrides for a thread on an OpenAI connection: a model provider of its own
 * that reads the key from `CONNECTION_KEY_ENV` and needs no OpenAI sign-in. Empty otherwise.
 */
export function codexConnectionOverrides(
  opts: SessionOptions,
): Record<string, string | boolean | string[]> {
  const conn = opts.apiConnection;
  if (conn?.provider !== "openai") return {};
  const p = `model_providers.${CONNECTION_PROVIDER_ID}`;
  return {
    model_provider: CONNECTION_PROVIDER_ID,
    [`${p}.name`]: "OpenAI API key (Agent Rishi connection)",
    [`${p}.base_url`]: conn.baseUrl,
    [`${p}.env_key`]: CONNECTION_KEY_ENV,
    [`${p}.wire_api`]: "responses",
    [`${p}.requires_openai_auth`]: false,
    // The provider reads the key; the agent's shell commands don't get it.
    "shell_environment_policy.exclude": [CONNECTION_KEY_ENV],
  };
}

/**
 * The OpenCode session's config for its connection (`openCodeConnectionConfig`); empty without
 * one. `proxyUrl` is the loopback proxy that adds a key (`startConnectionProxy`); a keyless
 * connection is reached directly.
 */
export function openCodeSessionConnection(
  opts: SessionOptions,
  proxyUrl?: string,
): Record<string, unknown> {
  const conn = opts.apiConnection;
  if (!conn) return {};
  const chosen = connectionModel(opts.model ?? undefined, conn.models);
  const models = [...new Set([...(conn.models ?? []), ...(chosen ? [chosen] : [])])];
  return openCodeConnectionConfig(proxyUrl ?? conn.baseUrl, models, conn.limits);
}

/**
 * OpenCode 2's inline config for an OpenAI-compatible connection at `baseUrl`, with the models
 * a session may switch between. It never holds a key: one is added by the proxy at `baseUrl`.
 *
 * `limits` are what each model takes per request. Without them OpenCode 2.x doesn't compact, and
 * asks for a 32,000-token answer every time, so a long conversation ends in the provider refusing
 * the request once the two no longer fit the model's window.
 */
export function openCodeConnectionConfig(
  baseUrl: string,
  models: readonly string[],
  limits: SessionApiConnection["limits"] = {},
): Record<string, unknown> {
  return {
    providers: {
      [CONNECTION_PROVIDER_ID]: {
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: baseUrl },
        models: Object.fromEntries(
          models.map((m) => [m, { name: m, ...(limits[m] ? { limit: limits[m] } : {}) }]),
        ),
      },
    },
  };
}

const GEMINI_DEFAULT = "https://generativelanguage.googleapis.com/v1beta";

/**
 * How a Gemini CLI session on a connection authenticates over ACP: `gemini-api-key`, with the
 * key in `_meta["api-key"]`. Gemini CLI keeps it in memory (no environment, file or keychain),
 * so its shell commands, hooks and MCP servers never get it. Another address than Google's own
 * goes in `_meta.gateway.baseUrl`, which outranks any `GOOGLE_GEMINI_BASE_URL`.
 */
export function geminiConnectionAuth(
  conn: SessionApiConnection,
): { methodId: string; meta: Record<string, unknown> } | undefined {
  if (conn.provider !== "gemini" || !conn.key) return undefined;
  return {
    methodId: "gemini-api-key",
    meta: {
      "api-key": conn.key,
      ...(conn.baseUrl === GEMINI_DEFAULT
        ? {}
        : { gateway: { baseUrl: conn.baseUrl.replace(/\/v1beta\/?$/, "") } }),
    },
  };
}

/**
 * Gemini CLI's settings for a connection session: API-key auth, and (should a key reach its
 * environment some other way) its shell commands' environment filtered
 * (`environmentVariableRedaction`, which also blocks other secret-looking names).
 */
export const GEMINI_CONNECTION_SETTINGS = {
  security: {
    auth: { selectedType: "gemini-api-key" },
    environmentVariableRedaction: { enabled: true, blocked: ["GEMINI_API_KEY"] },
  },
} as const;

/**
 * The session's own Gemini CLI home, whose `.gemini/settings.json` holds only
 * `GEMINI_CONNECTION_SETTINGS`. Kept per session (its chats live there too, for resume), in
 * Agent Rishi's home.
 */
function geminiHome(opts: SessionOptions): string {
  const root = opts.agentRishiHome ?? join(tmpdir(), "agent-rishi");
  const home = join(root, "connection-homes", opts.sessionId, "gemini");
  const dir = join(home, ".gemini");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileDurably(
    join(dir, "settings.json"),
    `${JSON.stringify(GEMINI_CONNECTION_SETTINGS, null, 2)}\n`,
    { mode: 0o600 },
  );
  return home;
}

/**
 * Refuse a Gemini CLI connection session when settings that outrank the session's own pick
 * another sign-in: Gemini CLI reads its merged settings again for each session, so a trusted
 * workspace's or the system's `security.auth` choosing Vertex AI or a Google login would run it
 * on that account instead of the key. The workspace's `.gemini/settings.json` and the system
 * settings file are checked (an untrusted workspace's settings would be ignored anyway); one
 * that can't be read is refused too, as what it picks can't be told.
 */
export function assertGeminiAuthPinned(cwd: string, env: Record<string, string> = {}): void {
  const system =
    env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ||
    process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ||
    geminiSystemSettingsPath();
  for (const file of [join(cwd, ".gemini", "settings.json"), system]) {
    if (!existsSync(file)) continue;
    let settings: unknown;
    try {
      settings = JSON.parse(stripJsonComments(readFileSync(file, "utf8")));
    } catch {
      throw geminiAuthRefused(`${file} can't be read to check its sign-in setting`);
    }
    for (const picked of geminiAuthChoices(settings)) {
      if (picked !== GEMINI_API_KEY_AUTH) {
        throw geminiAuthRefused(`${file} sets Gemini CLI's sign-in to ${picked}`);
      }
    }
  }
}

const GEMINI_API_KEY_AUTH = "gemini-api-key";

/** The sign-in choices a settings file makes: `security.auth` and the older top-level key. */
function geminiAuthChoices(settings: unknown): string[] {
  if (!settings || typeof settings !== "object") return [];
  const s = settings as Record<string, unknown>;
  const auth = (s.security as Record<string, unknown> | undefined)?.auth as
    | Record<string, unknown>
    | undefined;
  return [auth?.selectedType, auth?.enforcedType, s.selectedAuthType].filter(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
}

function geminiAuthRefused(why: string): ProviderSessionError {
  return new ProviderSessionError(
    "connection_auth_overridden",
    `This Gemini connection can't run here: ${why}, which would outrank the connection's key`,
    "setup",
  );
}

/** Gemini CLI's system settings file when no variable names one. */
function geminiSystemSettingsPath(): string {
  if (process.platform === "win32") return "C:ProgramDatagemini-clisettings.json";
  if (process.platform === "darwin") {
    return "/Library/Application Support/GeminiCli/settings.json";
  }
  return "/etc/gemini-cli/settings.json";
}

/** JSON with `//` and `/* *\/` comments (Gemini CLI's settings allow them) made plain JSON. */
function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else {
      out += c;
    }
  }
  return out;
}
