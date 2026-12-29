/** How long to wait before asking again: long enough for a new connection. */
const PAUSE_MS = 300;

/** GitHub's answers when it didn't get to the request: the next one usually works. */
const PASSING = new Set([502, 503, 504]);

/** Whether asking twice changes nothing: a GET, or a GraphQL query (always a POST). */
function onlyReads(url: string, init: RequestInit | undefined): boolean {
  const method = (init?.method ?? "GET").toUpperCase();
  if (method === "GET") return true;
  if (method !== "POST" || !new URL(url).pathname.endsWith("/graphql")) return false;
  return typeof init?.body === "string" && !/\bmutation\b/i.test(init.body);
}

/**
 * `ask`, asking a read once more when the connection dropped or GitHub answered that it couldn't
 * (502, 503, 504): one lost packet shouldn't fail a page or an agent's tool. A write is never sent
 * twice, since GitHub may have done it, and a rate limit's 503 says itself how long to wait.
 */
export function readingAgain(ask: typeof fetch): typeof fetch {
  return async (input, init) => {
    const again = async () => {
      await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
      return ask(input, init);
    };
    const url = input instanceof Request ? input.url : String(input);
    if (!onlyReads(url, init)) return ask(input, init);
    let first: Response;
    try {
      first = await ask(input, init);
    } catch (error) {
      if (init?.signal?.aborted) throw error;
      return again();
    }
    if (!PASSING.has(first.status) || first.headers.has("retry-after")) return first;
    await first.body?.cancel();
    return again();
  };
}
