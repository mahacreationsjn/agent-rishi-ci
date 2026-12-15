import type { ApiProvider, ModelLimits } from "@agent-rishi/contracts";

type Json = Record<string, unknown>;

const tokens = (...values: unknown[]): number | undefined =>
  values.find((v): v is number => Number.isInteger(v) && (v as number) > 0);
const within = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});

/**
 * A model's limits, as OpenAI-style servers publish them in `GET /models`: no two use the same
 * fields, so each known name is read. Undefined when the context window isn't given. The
 * answer's limit is the provider's maximum, else what it allows by default (Sarvam AI); one that
 * fills the whole window would leave no room for the request, so it is left out.
 */
export function listedLimits(m: Json): ModelLimits | undefined {
  const context = tokens(m.context_length, m.context_window, m.max_model_len);
  if (!context) return undefined;
  const output = tokens(
    m.max_completion_tokens,
    m.max_output_tokens,
    within(m.top_provider).max_completion_tokens,
    within(m.default_parameters).max_tokens,
  );
  return { context, ...(output && output < context ? { output } : {}) };
}

/**
 * Why a listed model may not run a session, from its provider's own list, so a failed check
 * isn't the only thing the owner sees. Only Sarvam AI's `type` and `access` are known.
 */
export function listedNote(provider: ApiProvider, m: Json): string | undefined {
  if (provider !== "sarvam-ai") return undefined;
  if (typeof m.type === "string" && m.type !== "chat") {
    return `Not a chat model (${m.type.slice(0, 40)}), so no session can run on it.`;
  }
  if (m.supports_tools === false) return "It can't call tools, which every session needs.";
  if (m.access === "provisioned") {
    return "Provisioned access: Sarvam AI has to turn it on for your organisation first.";
  }
  return undefined;
}
