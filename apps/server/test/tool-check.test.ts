import type { ApiProvider } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import {
  CHECK_TOOL,
  COMPATIBLE_TOOL_CHECK_TIMEOUT_MS,
  checkToolUse,
  TOOL_CHECK_TIMEOUT_MS,
  toolCheckTimeout,
} from "../src/services/connections/tool-check";

/** The tool-call check (`docs/foundation.md` §4.2): one request per provider's own API. */

const KEY = "sk-test-0123456789abcdef";

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  redirect: RequestInit["redirect"];
}

/** A provider stub answering every request with `answer()`, recording each one. */
function stub(answer: () => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: Object.fromEntries(new Headers(init?.headers)),
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      redirect: init?.redirect,
    });
    return answer();
  }) as typeof fetch;
  return { fetch: fetchStub, seen };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const sse = (chunks: unknown[]) =>
  new Response(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });

const RIGHT = { a: 17, b: 25 };

const run = (
  provider: ApiProvider,
  baseUrl: string,
  fetchStub: typeof fetch,
  key: string | null = KEY,
) => checkToolUse({ provider, baseUrl, key, model: "m-1", fetch: fetchStub });

describe("the tool-call check's request, in each CLI's own API", () => {
  it("Anthropic: Messages with x-api-key and an input_schema tool", async () => {
    const api = stub(() =>
      json({
        content: [{ type: "tool_use", name: CHECK_TOOL, input: RIGHT }],
        stop_reason: "tool_use",
      }),
    );
    expect(await run("anthropic", "https://api.anthropic.com/v1", api.fetch)).toMatchObject({
      result: "passed",
    });
    const [req] = api.seen;
    expect(req).toMatchObject({
      url: "https://api.anthropic.com/v1/messages",
      method: "POST",
      redirect: "manual",
    });
    expect(req?.headers).toMatchObject({
      "x-api-key": KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    });
    expect(req?.headers.authorization).toBeUndefined();
    expect(req?.body).toMatchObject({
      model: "m-1",
      tools: [{ name: CHECK_TOOL, input_schema: { type: "object", required: ["a", "b"] } }],
    });
  });

  it("OpenAI: Responses (as Codex uses it) with a bearer key and a function tool", async () => {
    const api = stub(() =>
      json({
        status: "completed",
        output: [
          { type: "reasoning", summary: [] },
          { type: "function_call", name: CHECK_TOOL, arguments: JSON.stringify(RIGHT) },
        ],
      }),
    );
    expect((await run("openai", "https://api.openai.com/v1", api.fetch)).result).toBe("passed");
    expect(api.seen[0]).toMatchObject({ url: "https://api.openai.com/v1/responses" });
    expect(api.seen[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(api.seen[0]?.body).toMatchObject({
      model: "m-1",
      store: false,
      tools: [{ type: "function", name: CHECK_TOOL }],
    });
  });

  it("Gemini: generateContent at the model's own path, with x-goog-api-key", async () => {
    const api = stub(() =>
      json({
        candidates: [
          {
            content: { parts: [{ functionCall: { name: CHECK_TOOL, args: RIGHT } }] },
            finishReason: "STOP",
          },
        ],
      }),
    );
    expect(
      (await run("gemini", "https://generativelanguage.googleapis.com/v1beta", api.fetch)).result,
    ).toBe("passed");
    expect(api.seen[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/m-1:generateContent",
    );
    expect(api.seen[0]?.headers["x-goog-api-key"]).toBe(KEY);
    expect(api.seen[0]?.body).toMatchObject({
      tools: [{ functionDeclarations: [{ name: CHECK_TOOL }] }],
    });
  });

  it("xAI, Sarvam AI and compatible servers: Chat Completions, streamed, with a bearer key", async () => {
    // A call split over pieces, as streamed tool calls arrive.
    const stream = () =>
      sse([
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { name: CHECK_TOOL, arguments: '{"a":' } }],
              },
            },
          ],
        },
        {
          choices: [
            { delta: { tool_calls: [{ index: 0, function: { arguments: '17,"b":25}' } }] } },
          ],
        },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    for (const provider of ["xai", "sarvam-ai", "openai-compatible"] as const) {
      const api = stub(stream);
      expect((await run(provider, "https://api.example.test/v1", api.fetch)).result).toBe("passed");
      expect(api.seen[0]?.url).toBe("https://api.example.test/v1/chat/completions");
      // Sarvam AI too: OpenCode's proxy sends a bearer key, so the check does.
      expect(api.seen[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(api.seen[0]?.headers["api-subscription-key"]).toBeUndefined();
      expect(api.seen[0]?.body).toMatchObject({
        stream: true,
        tools: [{ type: "function", function: { name: CHECK_TOOL } }],
      });
    }
  });

  it("sends no key to a keyless local server, and reads an answer that wasn't streamed", async () => {
    const api = stub(() =>
      json({
        choices: [
          {
            message: {
              tool_calls: [{ function: { name: CHECK_TOOL, arguments: '{"a":"17","b":25}' } }],
            },
            finish_reason: "tool_calls",
          },
        ],
      }),
    );
    expect(
      (await run("openai-compatible", "http://127.0.0.1:11434/v1", api.fetch, null)).result,
    ).toBe("passed");
    expect(api.seen[0]?.headers.authorization).toBeUndefined();
  });

  it("takes a name repeated whole in every streamed piece", async () => {
    const api = stub(() =>
      sse([
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { name: CHECK_TOOL, arguments: '{"a":17,' } }],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { name: CHECK_TOOL, arguments: '"b":25}' } }],
              },
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]),
    );
    expect((await run("xai", "https://api.x.ai/v1", api.fetch)).result).toBe("passed");
  });
});

describe("what the check concludes", () => {
  const anthropic = (answer: () => Response) =>
    run("anthropic", "https://a.test/v1", stub(answer).fetch);

  it("fails a model that answers in text, calls with other numbers, or calls another tool", async () => {
    expect(
      await anthropic(() =>
        json({ content: [{ type: "text", text: "42" }], stop_reason: "end_turn" }),
      ),
    ).toEqual({ result: "failed", message: "Answered without calling the tool" });
    expect(
      (
        await anthropic(() =>
          json({
            content: [{ type: "tool_use", name: CHECK_TOOL, input: { a: 1, b: 2 } }],
            stop_reason: "tool_use",
          }),
        )
      ).result,
    ).toBe("failed");
    expect(
      (
        await anthropic(() =>
          json({
            content: [{ type: "tool_use", name: "other", input: RIGHT }],
            stop_reason: "tool_use",
          }),
        )
      ).message,
    ).toMatch(/wasn't offered/);
  });

  it("fails a model whose API refuses a request with a tool", async () => {
    for (const status of [400, 404, 422]) {
      const out = await anthropic(() => json({ error: { message: `bad ${KEY}` } }, status));
      expect(out.result).toBe("failed");
      expect(out.message).toContain(`HTTP ${status}`);
      expect(out.message).not.toContain(KEY);
    }
  });

  it("can't tell from a cut-off answer, a refused key, a limit, a server error or a strange answer", async () => {
    const cases: Array<[ApiProvider, () => Response]> = [
      [
        "anthropic",
        () => json({ content: [{ type: "text", text: "…" }], stop_reason: "max_tokens" }),
      ],
      ["openai", () => json({ status: "incomplete", output: [{ type: "reasoning" }] })],
      [
        "gemini",
        () => json({ candidates: [{ content: { parts: [] }, finishReason: "MAX_TOKENS" }] }),
      ],
      ["gemini", () => json({ promptFeedback: { blockReason: "OTHER" } })],
      ["xai", () => sse([{ choices: [{ delta: { content: "hm" }, finish_reason: "length" }] }])],
      ["xai", () => sse([{ error: { message: "overloaded" } }])],
      // A call cut off mid-arguments, by its token limit or with no end at all.
      [
        "xai",
        () =>
          sse([
            {
              choices: [
                {
                  delta: {
                    tool_calls: [{ index: 0, function: { name: CHECK_TOOL, arguments: '{"a":1' } }],
                  },
                },
              ],
            },
            { choices: [{ delta: {}, finish_reason: "length" }] },
          ]),
      ],
      [
        "xai",
        () =>
          sse([
            {
              choices: [
                {
                  delta: {
                    tool_calls: [{ index: 0, function: { name: CHECK_TOOL, arguments: '{"a":1' } }],
                  },
                },
              ],
            },
          ]),
      ],
      ["anthropic", () => json({}, 401)],
      ["anthropic", () => json({}, 429)],
      ["anthropic", () => json({}, 503)],
      ["anthropic", () => new Response("<html>not json</html>")],
    ];
    for (const [provider, answer] of cases) {
      expect((await run(provider, "https://a.test/v1", stub(answer).fetch)).result).toBe("error");
    }
  });
});

describe("the check's key", () => {
  it("doesn't follow a redirect", async () => {
    const api = stub(
      () => new Response(null, { status: 307, headers: { location: "https://evil.test/" } }),
    );
    const out = await run("anthropic", "https://a.test/v1", api.fetch);
    expect(out.result).toBe("error");
    expect(out.message).toMatch(/sent the request elsewhere/);
    expect(api.seen).toHaveLength(1);
  });

  it("isn't quoted when the request or the answer's stream fails", async () => {
    const thrown = stub(() => {
      throw Object.assign(new Error(`connect failed: Bearer ${KEY}`), { cause: { code: KEY } });
    });
    const failed = await run("openai", "https://a.test/v1", thrown.fetch);
    expect(failed.result).toBe("error");
    expect(failed.message).not.toContain(KEY);

    const broken = stub(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"content":'));
              controller.error(new Error(`reset while sending ${KEY}`));
            },
          }),
        ),
    );
    const cut = await run("anthropic", "https://a.test/v1", broken.fetch);
    expect(cut.result).toBe("error");
    expect(cut.message).toMatch(/broke off/);
    expect(cut.message).not.toContain(KEY);
  });

  it("isn't sent when it can't go in a header, or once its grant is gone", async () => {
    const api = stub(() => json({}));
    const spaced = await checkToolUse({
      provider: "anthropic",
      baseUrl: "https://a.test/v1",
      key: "has a space",
      model: "m",
      fetch: api.fetch,
    });
    expect(spaced.result).toBe("error");
    const revoked = await checkToolUse({
      provider: "anthropic",
      baseUrl: "https://a.test/v1",
      key: KEY,
      model: "m",
      fetch: api.fetch,
      stillAllowed: () => false,
    });
    expect(revoked.result).toBe("error");
    expect(api.seen).toHaveLength(0);
  });
});

describe("how long the check waits", () => {
  it("gives a compatible server, often a local model that must load first, three minutes", () => {
    expect(toolCheckTimeout("openai-compatible")).toBe(COMPATIBLE_TOOL_CHECK_TIMEOUT_MS);
    expect(COMPATIBLE_TOOL_CHECK_TIMEOUT_MS).toBe(180_000);
    for (const provider of ["anthropic", "openai", "gemini", "xai", "sarvam-ai"] as const) {
      expect(toolCheckTimeout(provider)).toBe(TOOL_CHECK_TIMEOUT_MS);
    }
    expect(TOOL_CHECK_TIMEOUT_MS).toBe(60_000);
  });
});
