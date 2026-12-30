import type { AgentEvent } from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { type ConnectionProxy, startConnectionProxy } from "../src/opencode/connection-proxy";
import { AnsweredModels } from "../src/util/answered-models";

const KEY = "test-key-0123456789";
let proxy: ConnectionProxy | undefined;
afterEach(async () => {
  await proxy?.close();
  proxy = undefined;
});

/** What the proxy says answered, for one request, and the body the agent CLI got. */
async function ask(body: string | Uint8Array[], type: string, init: RequestInit = {}) {
  const names: (string | null)[] = [];
  const api = (async () =>
    new Response(
      typeof body === "string"
        ? body
        : new ReadableStream({
            start(c) {
              for (const part of body) c.enqueue(part);
              c.close();
            },
          }),
      { status: init.method === "FAIL" ? 429 : 200, headers: { "content-type": type } },
    )) as unknown as typeof fetch;
  proxy = await startConnectionProxy("https://api.example/v1", KEY, api, "authorization", (n) =>
    names.push(n),
  );
  const method = init.method === "GET" ? "GET" : "POST";
  const res = await fetch(`${proxy.url}/chat/completions`, {
    method,
    ...(method === "POST" ? { body: "{}" } : {}),
  });
  return { names, text: await res.text() };
}
const sse = (...chunks: object[]) =>
  `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;

describe("the model an API says answered", () => {
  it("is read from a streamed answer, which reaches the agent unchanged", async () => {
    const body = sse(
      { id: "1", model: "sarvam-105b", choices: [{ delta: { content: "నమస్తే" } }] },
      { id: "1", model: "sarvam-105b", choices: [] },
    );
    // Cut inside a letter and inside the name: no part is a whole line.
    const bytes = new TextEncoder().encode(body);
    const parts = [bytes.slice(0, 21), bytes.slice(21, 78), bytes.slice(78)];
    expect(await ask(parts, "text/event-stream; charset=utf-8")).toEqual({
      names: ["sarvam-105b"],
      text: body,
    });
  });

  it("is read from a whole answer, and from the Responses API's events", async () => {
    const whole = JSON.stringify({ choices: [{ message: { content: "ok" } }], model: "m-1" });
    expect(await ask(whole, "application/json")).toEqual({ names: ["m-1"], text: whole });
    await proxy?.close();
    const events = sse({ type: "response.created", response: { model: "m-2" } });
    expect((await ask(events, "text/event-stream")).names).toEqual(["m-2"]);
  });

  it("isn't what the answer's own text claims", async () => {
    const content = '{"model":"somebody-else"}';
    const body = sse({ choices: [{ delta: { content } }] }, { model: "m-1", choices: [] });
    expect((await ask(body, "text/event-stream")).names).toEqual(["m-1"]);
  });

  it("is unknown when an answer names none, and nothing when none was given", async () => {
    expect((await ask(sse({ choices: [] }), "text/event-stream")).names).toEqual([null]);
    await proxy?.close();
    expect((await ask("not json", "application/json")).names).toEqual([null]);
    await proxy?.close();
    // A refused request and a list of models aren't answers.
    expect((await ask('{"model":"m"}', "application/json", { method: "FAIL" })).names).toEqual([]);
    await proxy?.close();
    expect((await ask('{"model":"m"}', "application/json", { method: "GET" })).names).toEqual([]);
  });
});

describe("the models a session's usage names", () => {
  const usage: AgentEvent = {
    type: "usage.updated",
    threadId: "t",
    turnId: "u",
    usage: { inputTokens: 1 },
  };
  const answered = (a: AnsweredModels) => {
    const e = a.stamp(usage);
    return e.type === "usage.updated" ? e.usage.answered : undefined;
  };

  it("are each one once, with how they are known", () => {
    const a = new AnsweredModels("answer");
    expect(a.stamp(usage)).toEqual(usage);
    for (const name of ["m-1", "m-1", "m-2"]) a.note(name);
    expect(answered(a)).toEqual({ models: ["m-1", "m-2"], known: "answer" });
  });

  it("aren't proven any more once an answer came without a name", () => {
    const a = new AnsweredModels("answer");
    a.note("m-1");
    a.note(null);
    expect(answered(a)).toEqual({ models: ["m-1"], known: "asked" });
  });

  it("leave out Claude Code's own messages, and stay within what an event may hold", () => {
    const a = new AnsweredModels("cli");
    a.note("<synthetic>");
    expect(answered(a)).toBeUndefined();
    for (let i = 0; i < 50; i++) a.note(`${i}${"x".repeat(500)}`);
    const all = answered(a);
    expect(all?.models).toHaveLength(20);
    expect(all?.known).toBe("asked");
    expect(Math.max(...(all?.models ?? []).map((m) => m.length))).toBeLessThanOrEqual(200);
  });
});
