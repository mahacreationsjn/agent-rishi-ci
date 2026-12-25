/**
 * `fetch` for the connection test of a remote MCP server (§12.4). The request carries the user's
 * key for that server, so it goes to that server alone: a redirect is followed within its origin
 * and is an error elsewhere. What it answers is read up to a limit.
 */

/** Bytes a server may send in one test, all its answers together. */
export const MCP_TEST_MAX_BYTES = 20 * 1024 * 1024;
export const TOO_MUCH = `The server sent more than ${MCP_TEST_MAX_BYTES / (1024 * 1024)} MB`;
const MAX_REDIRECTS = 3;
/** The redirects that keep the method and the body. */
const KEEPS_REQUEST = new Set([307, 308]);
const NO_BODY = new Set([204, 205, 304]);

export function testFetch(
  max = MCP_TEST_MAX_BYTES,
  send: typeof fetch = fetch,
): (url: string | URL, init?: RequestInit) => Promise<Response> {
  let received = 0;
  const count = () =>
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > max) controller.error(new Error(TOO_MUCH));
        else controller.enqueue(chunk);
      },
    });
  return async (url, init) => {
    let target = new URL(url);
    for (let hop = 0; ; hop++) {
      const res = await send(target, { ...init, redirect: "manual" });
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (location === null) {
        if (!res.body || NO_BODY.has(res.status)) return res;
        const { status, statusText, headers } = res;
        return new Response(res.body.pipeThrough(count()), { status, statusText, headers });
      }
      await res.body?.cancel().catch(() => undefined);
      const next = new URL(location, target);
      const method = init?.method ?? "GET";
      const same = next.origin === target.origin;
      if (!same || hop >= MAX_REDIRECTS || !(method === "GET" || KEEPS_REQUEST.has(res.status))) {
        throw new Error(
          `The server redirects to ${next.origin}${next.pathname}. Use that address if you trust it`,
        );
      }
      target = next;
    }
  };
}
