import { afterEach, describe, expect, it } from "vitest";
import { type ConnectionProxy, startConnectionProxy } from "../src/opencode/connection-proxy";

const KEY = "xai-test-0123456789abcdef";

let proxy: ConnectionProxy | undefined;
afterEach(async () => {
  await proxy?.close();
  proxy = undefined;
});

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  redirect: RequestInit["redirect"];
}

/** A provider stub that records each request and answers with `answer`. */
function upstream(answer: () => Response) {
  const seen: Seen[] = [];
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = init?.body ? await new Response(init.body).text() : "";
    seen.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: Object.fromEntries(new Headers(init?.headers)),
      body,
      redirect: init?.redirect,
    });
    return answer();
  }) as typeof fetch;
  return { fetch: fetchStub, seen };
}

describe("the connection proxy OpenCode reaches its API through", () => {
  it("adds the key in place of OpenCode's own, at the connection's address, and streams the answer", async () => {
    const api = upstream(
      () =>
        new Response("data: one\n\ndata: two\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream", "x-request-id": "r1" },
        }),
    );
    proxy = await startConnectionProxy("https://api.x.ai/v1/", KEY, api.fetch);
    expect(proxy.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[\w-]{20,}$/);
    expect(proxy.url).not.toContain(KEY);
    const res = await fetch(`${proxy.url}/chat/completions?x=1`, {
      method: "POST",
      headers: { authorization: "Bearer from-opencode", "content-type": "application/json" },
      body: JSON.stringify({ model: "grok-a", stream: true }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-request-id")).toBe("r1");
    expect(await res.text()).toBe("data: one\n\ndata: two\n\n");
    expect(api.seen).toHaveLength(1);
    expect(api.seen[0]).toMatchObject({
      url: "https://api.x.ai/v1/chat/completions?x=1",
      method: "POST",
      body: JSON.stringify({ model: "grok-a", stream: true }),
      // The key stays with the address the connection was verified at.
      redirect: "manual",
    });
    expect(api.seen[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it("answers 404 without its secret path, and a fixed 502 when the API can't be reached", async () => {
    const api = upstream(() => {
      throw new Error(`connect failed for ${KEY}`);
    });
    proxy = await startConnectionProxy("https://api.x.ai/v1", KEY, api.fetch);
    const origin = new URL(proxy.url).origin;
    expect((await fetch(`${origin}/chat/completions`)).status).toBe(404);
    expect((await fetch(`${origin}/wrong-secret/models`)).status).toBe(404);
    expect(api.seen).toHaveLength(0);
    const failed = await fetch(`${proxy.url}/models`);
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain(KEY);
  });
});
