import { hideValues } from "../vault/redaction";

/**
 * One request to a connection's provider, with its key (`docs/foundation.md` §4): what the
 * models list and the tool-call check share.
 *
 * A key leaves only in the request's own header, to the address the owner set: redirects are
 * not followed, answers are read up to a size limit, and nothing a server or the network says
 * is passed on as it came (a transport error may quote a header). Every failure, including one
 * while the answer is read, is reported in fixed words with at most the host and an HTTP status.
 */

/** The largest answer read, in bytes. */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Why a request got no usable answer. `not_allowed`: the key stopped being granted. `unreachable`:
 * no answer (or it broke off). `redirect`: the server sent it elsewhere. `too_large`: the answer
 * passed `MAX_BODY_BYTES`.
 */
export class ProviderRequestError extends Error {
  constructor(
    readonly reason: "not_allowed" | "unreachable" | "redirect" | "too_large",
    message: string,
  ) {
    super(message);
    this.name = "ProviderRequestError";
  }
}

export interface ProviderRequest {
  url: URL;
  method?: "GET" | "POST";
  headers: Record<string, string>;
  /** Sent as JSON. */
  body?: unknown;
  /** The connection's key, if any: hidden from every message. */
  key: string | null;
  fetch?: typeof fetch;
  timeoutMs: number;
  /** Called just before the request; it isn't sent if this returns false (the grant was removed). */
  stillAllowed?: () => boolean;
}

/** An answer: its status, and its text when it was a success (2xx). */
export interface ProviderAnswer {
  status: number;
  /** The answer's text for a 2xx status; null otherwise (it is not read). */
  text: string | null;
}

/** Whether a key can go in a request header as it is. */
export function headerSafe(key: string): boolean {
  return /^[\x21-\x7e]+$/.test(key);
}

/** The host, as it may appear in a message. */
export function hostLabel(url: URL, key: string | null): string {
  return key ? hideValues(url.host, [key]) : url.host;
}

/** Why a request didn't get an answer, in fixed words. */
function transportReason(error: unknown, key: string | null): string {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return "it didn't answer in time";
  }
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  if (typeof code !== "string" || !/^[A-Z_]{3,40}$/.test(code)) return "the request failed";
  return key && code.includes(key) ? "the request failed" : code;
}

/** The answer's text, or null once it passes `MAX_BODY_BYTES`. */
async function readCapped(res: Response): Promise<string | null> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Send one request; see the module comment for what it guarantees. */
export async function providerRequest(req: ProviderRequest): Promise<ProviderAnswer> {
  const host = hostLabel(req.url, req.key);
  if (req.stillAllowed && !req.stillAllowed()) {
    throw new ProviderRequestError("not_allowed", "Its key stopped being granted during the check");
  }
  const headers: Record<string, string> = { accept: "application/json", ...req.headers };
  if (req.body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await (req.fetch ?? fetch)(req.url, {
      method: req.method ?? "GET",
      headers,
      ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(req.timeoutMs),
    });
  } catch (error) {
    throw new ProviderRequestError(
      "unreachable",
      `Couldn't reach ${host}: ${transportReason(error, req.key)}`,
    );
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new ProviderRequestError(
      "redirect",
      `${host} sent the request elsewhere (HTTP ${res.status}); Agent Rishi doesn't follow it with a key. Set the base URL it points to.`,
    );
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return { status: res.status, text: null };
  }
  let text: string | null;
  try {
    text = await readCapped(res);
  } catch (error) {
    throw new ProviderRequestError(
      "unreachable",
      `${host}'s answer broke off: ${transportReason(error, req.key)}`,
    );
  }
  if (text === null) {
    throw new ProviderRequestError("too_large", `${host} answered with too much data`);
  }
  return { status: res.status, text };
}

/** `base` with `path` added to its path, never by joining strings. */
export function endpoint(base: string, path: string, query: Record<string, string | null> = {}) {
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
  for (const [k, v] of Object.entries(query)) if (v !== null) url.searchParams.set(k, v);
  return url;
}
