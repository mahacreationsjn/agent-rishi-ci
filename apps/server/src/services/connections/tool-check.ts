import type { ApiProvider, ModelToolCheckResult } from "@agent-rishi/contracts";
import {
  endpoint,
  headerSafe,
  hostLabel,
  ProviderRequestError,
  providerRequest,
} from "./provider-http";

/**
 * The tool-call check (`docs/foundation.md` §4.2): one short request that offers a model one
 * tool and asks it to call it, in the API the session's CLI uses with that connection:
 *
 * - Anthropic (Claude Code): Messages, `POST /messages`.
 * - OpenAI (Codex, `wire_api = "responses"`): Responses, `POST /responses`.
 * - Gemini (Gemini CLI): `POST /models/<id>:generateContent`.
 * - xAI, Sarvam AI and compatible servers (OpenCode): Chat Completions, `POST /chat/completions`,
 *   streamed as OpenCode streams it, with a bearer key as its connection proxy sends it.
 *
 * It costs a few tokens. One round only: a call with the right name and arguments passes. The
 * request carries the key the way `model-list.ts` does (`provider-http.ts`), and every outcome
 * is in fixed words: nothing a server says is passed on.
 */

export const CHECK_TOOL = "add_numbers";
const A = 17;
const B = 25;
export const CHECK_PROMPT = `Call the ${CHECK_TOOL} tool with a = ${A} and b = ${B}. Don't answer in text.`;
const DESCRIPTION = "Adds two integers and returns their sum.";
const PARAMETERS = {
  type: "object",
  properties: {
    a: { type: "integer", description: "The first number" },
    b: { type: "integer", description: "The second number" },
  },
  required: ["a", "b"],
} as const;
/** Gemini's schema names its types in capitals. */
const GEMINI_PARAMETERS = {
  type: "OBJECT",
  properties: {
    a: { type: "INTEGER", description: "The first number" },
    b: { type: "INTEGER", description: "The second number" },
  },
  required: ["a", "b"],
} as const;
const MAX_OUTPUT_TOKENS = 2048;

/** How long a provider's own API gets to answer the check. */
export const TOOL_CHECK_TIMEOUT_MS = 60_000;
/**
 * How long an OpenAI-compatible server gets: a local model on a CPU may first have to load into
 * memory, which took over a minute in a live test (Ollama, a 1.5B model).
 */
export const COMPATIBLE_TOOL_CHECK_TIMEOUT_MS = 180_000;

/** The time the check waits for `provider`. */
export function toolCheckTimeout(provider: ApiProvider): number {
  return provider === "openai-compatible"
    ? COMPATIBLE_TOOL_CHECK_TIMEOUT_MS
    : TOOL_CHECK_TIMEOUT_MS;
}

export interface ToolCheckOptions {
  provider: ApiProvider;
  /** The connection's resolved base URL (`baseUrlFor`). */
  baseUrl: string;
  key: string | null;
  model: string;
  fetch?: typeof fetch;
  /** Defaults to `toolCheckTimeout(provider)`. */
  timeoutMs?: number;
  /** Called before the request; it isn't sent if this returns false (the grant was removed). */
  stillAllowed?: () => boolean;
}

export interface ToolCheckOutcome {
  result: ModelToolCheckResult;
  message: string;
  /** True when the server refused the key (HTTP 401 or 403). */
  authRefused?: boolean;
}

type Json = Record<string, unknown>;

/** What a model's answer held: the calls it made, and whether it stopped early. */
interface Answer {
  calls: { name: unknown; args: unknown }[];
  /** It stopped before finishing (a token limit, or no answer at all). */
  cutOff: boolean;
}

const PASSED: ToolCheckOutcome = { result: "passed", message: "Called the tool as asked" };

export async function checkToolUse(opts: ToolCheckOptions): Promise<ToolCheckOutcome> {
  if (opts.key !== null && !headerSafe(opts.key)) {
    return {
      result: "error",
      message:
        "The key has spaces or characters a request header can't carry. Enter it again in the Vault.",
    };
  }
  const req = request(opts);
  const host = hostLabel(req.url, opts.key);
  let answer: Awaited<ReturnType<typeof providerRequest>>;
  try {
    answer = await providerRequest({
      ...req,
      method: "POST",
      key: opts.key,
      fetch: opts.fetch,
      timeoutMs: opts.timeoutMs ?? toolCheckTimeout(opts.provider),
      stillAllowed: opts.stillAllowed,
    });
  } catch (error) {
    if (error instanceof ProviderRequestError) return { result: "error", message: error.message };
    throw error;
  }
  const { status, text } = answer;
  if (status === 400 || status === 404 || status === 422) {
    return {
      result: "failed",
      message: `${host} refused a request with a tool for this model (HTTP ${status})`,
    };
  }
  if (status === 401 || status === 403) {
    return {
      result: "error",
      message: `${host} refused the key (HTTP ${status})`,
      authRefused: true,
    };
  }
  if (status === 429) {
    return {
      result: "error",
      message: `${host} is limiting requests or the account is out of credit (HTTP 429)`,
    };
  }
  if (text === null) return { result: "error", message: `${host} answered HTTP ${status}` };
  const parsed = req.read(text);
  if (!parsed) return { result: "error", message: `${host} didn't answer as expected` };
  return judge(parsed);
}

/** Pass, fail or can't tell, from what the model did. */
function judge(answer: Answer): ToolCheckOutcome {
  const ours = answer.calls.filter((c) => c.name === CHECK_TOOL);
  if (ours.some((c) => rightArgs(c.args))) return PASSED;
  // Anything short of that in an answer that stopped early (a call cut off mid-arguments, say)
  // tells nothing either way.
  if (answer.cutOff) {
    return {
      result: "error",
      message: "Its answer stopped before it finished, so the check couldn't tell",
    };
  }
  if (ours.length > 0) {
    return { result: "failed", message: "Called the tool, but not with the numbers asked" };
  }
  if (answer.calls.length > 0)
    return { result: "failed", message: "Called a tool that wasn't offered" };
  return { result: "failed", message: "Answered without calling the tool" };
}

/** `{ a: 17, b: 25 }`, given as an object or as JSON text; numbers given as text count. */
function rightArgs(args: unknown): boolean {
  let value = args;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return false;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { a, b } = value as Json;
  const num = (v: unknown) =>
    typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : Number.NaN;
  return num(a) === A && num(b) === B;
}

const asJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObject) : []);

interface Request {
  url: URL;
  headers: Record<string, string>;
  body: unknown;
  /** The answer's calls, or null when it isn't the expected shape. */
  read: (text: string) => Answer | null;
}

function request(opts: ToolCheckOptions): Request {
  const key = opts.key;
  const bearer: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {};
  switch (opts.provider) {
    case "anthropic":
      return {
        url: endpoint(opts.baseUrl, "messages"),
        headers: { ...(key ? { "x-api-key": key } : {}), "anthropic-version": "2023-06-01" },
        body: {
          model: opts.model,
          max_tokens: MAX_OUTPUT_TOKENS,
          tools: [{ name: CHECK_TOOL, description: DESCRIPTION, input_schema: PARAMETERS }],
          messages: [{ role: "user", content: CHECK_PROMPT }],
        },
        read: readAnthropic,
      };
    case "openai":
      return {
        url: endpoint(opts.baseUrl, "responses"),
        headers: bearer,
        body: {
          model: opts.model,
          input: CHECK_PROMPT,
          tools: [
            {
              type: "function",
              name: CHECK_TOOL,
              description: DESCRIPTION,
              parameters: PARAMETERS,
              strict: false,
            },
          ],
          max_output_tokens: MAX_OUTPUT_TOKENS,
          store: false,
        },
        read: readResponses,
      };
    case "gemini":
      return {
        url: endpoint(opts.baseUrl, `models/${encodeURIComponent(opts.model)}:generateContent`),
        headers: key ? { "x-goog-api-key": key } : {},
        body: {
          contents: [{ role: "user", parts: [{ text: CHECK_PROMPT }] }],
          tools: [
            {
              functionDeclarations: [
                { name: CHECK_TOOL, description: DESCRIPTION, parameters: GEMINI_PARAMETERS },
              ],
            },
          ],
          generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS },
        },
        read: readGemini,
      };
    default:
      return {
        url: endpoint(opts.baseUrl, "chat/completions"),
        headers: { ...bearer, accept: "text/event-stream, application/json" },
        body: {
          model: opts.model,
          messages: [{ role: "user", content: CHECK_PROMPT }],
          tools: [
            {
              type: "function",
              function: { name: CHECK_TOOL, description: DESCRIPTION, parameters: PARAMETERS },
            },
          ],
          tool_choice: "auto",
          max_tokens: MAX_OUTPUT_TOKENS,
          stream: true,
        },
        read: readChat,
      };
  }
}

/** Messages: `content[]` blocks, a call being `{ type: "tool_use", name, input }`. */
function readAnthropic(text: string): Answer | null {
  const body = asJson(text);
  if (!isObject(body) || !Array.isArray(body.content)) return null;
  const calls = list(body.content)
    .filter((b) => b.type === "tool_use")
    .map((b) => ({ name: b.name, args: b.input }));
  return { calls, cutOff: body.stop_reason === "max_tokens" };
}

/** Responses: `output[]` items, a call being `{ type: "function_call", name, arguments }`. */
function readResponses(text: string): Answer | null {
  const body = asJson(text);
  if (!isObject(body) || !Array.isArray(body.output)) return null;
  const calls = list(body.output)
    .filter((o) => o.type === "function_call")
    .map((o) => ({ name: o.name, args: o.arguments }));
  return { calls, cutOff: body.status !== "completed" };
}

/** generateContent: `candidates[0].content.parts[]`, a call being `{ functionCall }`. */
function readGemini(text: string): Answer | null {
  const body = asJson(text);
  if (!isObject(body)) return null;
  const candidate = list(body.candidates)[0];
  // No candidate: the prompt was blocked or nothing came back; that tells nothing of the model.
  if (!candidate) return { calls: [], cutOff: true };
  const content = isObject(candidate.content) ? candidate.content : {};
  const calls = list(content.parts)
    .map((p) => p.functionCall)
    .filter(isObject)
    .map((c) => ({ name: c.name, args: c.args }));
  if (candidate.finishReason === "MALFORMED_FUNCTION_CALL") {
    return { calls: [{ name: CHECK_TOOL, args: null }], cutOff: false };
  }
  return { calls, cutOff: candidate.finishReason !== "STOP" };
}

/**
 * Chat Completions, streamed (`data: {...}` lines, each `choices[0].delta.tool_calls[]` adding
 * to a call by its index) or, from a server that doesn't stream, the whole message at once.
 */
function readChat(text: string): Answer | null {
  const whole = asJson(text);
  if (isObject(whole)) {
    const choice = list(whole.choices)[0];
    if (!choice || !isObject(choice.message)) return null;
    const calls = list(choice.message.tool_calls)
      .map((c) => c.function)
      .filter(isObject)
      .map((f) => ({ name: f.name, args: f.arguments }));
    return { calls, cutOff: choice.finish_reason === "length" };
  }
  const calls = new Map<number, { name: string; args: string }>();
  let finish: unknown = null;
  let chunks = 0;
  for (const line of text.split(/\r?\n/)) {
    const data = line.startsWith("data:") ? line.slice(5).trim() : null;
    if (!data || data === "[DONE]") continue;
    const chunk = asJson(data);
    if (!isObject(chunk)) continue;
    if (chunk.error !== undefined) return { calls: [], cutOff: true };
    chunks++;
    const choice = list(chunk.choices)[0];
    if (!choice) continue;
    if (choice.finish_reason) finish = choice.finish_reason;
    const delta = isObject(choice.delta) ? choice.delta : {};
    for (const [n, call] of list(delta.tool_calls).entries()) {
      const index = typeof call.index === "number" ? call.index : n;
      const fn = isObject(call.function) ? call.function : {};
      const seen = calls.get(index) ?? { name: "", args: "" };
      // Most servers send the name once; some repeat it whole in every piece.
      if (typeof fn.name === "string" && fn.name !== seen.name) seen.name += fn.name;
      if (typeof fn.arguments === "string") seen.args += fn.arguments;
      calls.set(index, seen);
    }
  }
  if (chunks === 0) return null;
  return {
    calls: [...calls.values()].map((c) => ({ name: c.name, args: c.args })),
    cutOff: finish === null || finish === "length",
  };
}
