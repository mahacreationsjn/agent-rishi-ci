import { afterEach, describe, expect, it } from "vitest";
import { connections } from "../src/db/schema";
import { connectionDestination } from "../src/services/connections/connection-service";
import { CHECK_TOOL } from "../src/services/connections/tool-check";
import { connectionEnv, TEST_KEY as KEY } from "./support/connection-env";

/**
 * A connection's tool-call check (`docs/foundation.md` §4.2): stored per model, only for the
 * address and key it ran with, read under the connection's own grant, and a way to verify a
 * server that doesn't list its models.
 */

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
});

type Answer = { status?: number; body?: unknown };
const passed: Answer = {
  body: {
    content: [{ type: "tool_use", name: CHECK_TOOL, input: { a: 17, b: 25 } }],
    stop_reason: "tool_use",
  },
};
const inText: Answer = {
  body: { content: [{ type: "text", text: "42" }], stop_reason: "end_turn" },
};
const compatiblePassed: Answer = {
  body: {
    choices: [
      {
        message: { tool_calls: [{ function: { name: CHECK_TOOL, arguments: '{"a":17,"b":25}' } }] },
        finish_reason: "tool_calls",
      },
    ],
  },
};

/**
 * A provider: `GET …/models` lists `listed` (or answers 404 when null), and each tool-call
 * request gets the next of `answers` (the last one repeating). `hold` delays tool-call answers
 * until it resolves.
 */
function provider(listed: string[] | null, answers: Answer[], hold?: Promise<void>) {
  const calls: string[] = [];
  let n = 0;
  const fetchStub = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/models")) {
      if (!listed) return new Response("{}", { status: 404 });
      return Response.json({ data: listed.map((id) => ({ id })), has_more: false });
    }
    calls.push(url.pathname);
    if (hold) await hold;
    const { status = 200, body = {} } = answers[Math.min(n++, answers.length - 1)] ?? {};
    return Response.json(body, { status });
  }) as typeof fetch;
  return { fetch: fetchStub, calls };
}

async function anthropic(answers: Answer[], hold?: Promise<void>) {
  const api = provider(["claude-x", "claude-y"], answers, hold);
  const env = await connectionEnv(api.fetch);
  dispose = env.dispose;
  const key = env.vault.create({
    kind: "api-credential",
    name: "Key",
    provider: "anthropic",
    value: KEY,
  });
  const made = await env.service.create({ name: "A", provider: "anthropic", vaultItemId: key.id });
  return { ...env, api, key, made };
}

const checkOf = (c: { models: { id: string; toolCheck: unknown }[] }, id: string) =>
  c.models.find((m) => m.id === id)?.toolCheck;

describe("a model's tool-call check", () => {
  it("is kept with the model, read under the connection's grant, and never stores the key", async () => {
    const { service, vault, key, made, db, api } = await anthropic([passed, inText]);
    const a = await service.checkModel(made.id, "claude-x");
    expect(checkOf(a, "claude-x")).toMatchObject({ result: "passed" });
    const b = await service.checkModel(made.id, "claude-y");
    expect(checkOf(b, "claude-y")).toMatchObject({
      result: "failed",
      message: "Answered without calling the tool",
    });
    // Checks of two models are both kept.
    expect(checkOf(b, "claude-x")).toMatchObject({ result: "passed" });
    expect(api.calls).toEqual(["/v1/messages", "/v1/messages"]);
    const used = vault.audit({ itemId: key.id, limit: 50 }).filter((e) => e.action === "item.used");
    expect(used.at(0)?.detail).toContain(connectionDestination(made.id));
    expect(JSON.stringify(db.select().from(connections).all())).not.toContain(KEY);
  });

  it("is refused for a model the connection doesn't have", async () => {
    const { service, made } = await anthropic([passed]);
    await expect(service.checkModel(made.id, "other")).rejects.toMatchObject({
      code: "connection_model_unknown",
    });
  });

  it("is cleared when the address or key changes, and dropped if that happens while it runs", async () => {
    let release = () => {};
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const { service, made, api } = await anthropic([passed], hold);
    const running = service.checkModel(made.id, "claude-x");
    await new Promise((r) => setTimeout(r, 5));
    await service.update(made.id, { baseUrl: "https://gateway.example.test/v1" });
    release();
    const after = await running;
    expect(api.calls).toHaveLength(1);
    expect(checkOf(after, "claude-x")).toBeNull();
  });

  it("is dropped when the key's value changes while it runs", async () => {
    let release = () => {};
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const { service, vault, key, made } = await anthropic([passed], hold);
    const running = service.checkModel(made.id, "claude-x");
    await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 2));
    vault.update(key.id, { value: "sk-ant-test-rotated-0123456789" });
    release();
    expect(checkOf(await running, "claude-x")).toBeNull();
  });

  it("is dropped when its grant is removed, or the same key chosen again, while it runs", async () => {
    for (const change of ["revoke", "reselect"] as const) {
      dispose?.();
      let release = () => {};
      const hold = new Promise<void>((r) => {
        release = r;
      });
      const { service, vault, key, made } = await anthropic([passed], hold);
      const running = service.checkModel(made.id, "claude-x");
      await new Promise((r) => setTimeout(r, 5));
      if (change === "revoke") for (const g of vault.listGrants(key.id)) vault.revoke(g.id);
      else await service.update(made.id, { vaultItemId: key.id });
      release();
      expect(checkOf(await running, "claude-x"), change).toBeNull();
    }
  });

  it("is forgotten for an address the connection moved away from", async () => {
    const { service, made } = await anthropic([passed]);
    await service.checkModel(made.id, "claude-x");
    const moved = await service.update(made.id, { baseUrl: "https://gateway.example.test/v1" });
    expect(checkOf(moved, "claude-x") ?? null).toBeNull();
  });

  it("sends nothing under a broader grant once the connection's own is gone", async () => {
    const { service, vault, key, made, api } = await anthropic([passed]);
    for (const g of vault.listGrants(key.id)) vault.revoke(g.id);
    // A grant for anything, and one for this connection bound to a role a check doesn't have.
    vault.grant({ itemId: key.id });
    vault.grant({ itemId: key.id, destination: connectionDestination(made.id), role: "agent" });
    const after = await service.checkModel(made.id, "claude-x");
    expect(checkOf(after, "claude-x")).toMatchObject({ result: "error" });
    expect(api.calls).toEqual([]);
  });

  it("runs once for two asks of the same model at the same time", async () => {
    const { service, made, api } = await anthropic([passed]);
    await Promise.all([
      service.checkModel(made.id, "claude-x"),
      service.checkModel(made.id, "claude-x"),
    ]);
    expect(api.calls).toHaveLength(1);
  });
});

describe("the check at a session's first start", () => {
  const session = { id: "s1", role: "agent", projectId: null };

  it("runs only for a model with no check yet, or whose last one couldn't tell", async () => {
    const { service, made, api } = await anthropic([{ status: 503 }, passed]);
    await service.ensureToolCheck(made.id, "claude-x", session);
    expect(checkOf(service.get(made.id), "claude-x")).toMatchObject({ result: "error" });
    await service.ensureToolCheck(made.id, "claude-x", session);
    expect(checkOf(service.get(made.id), "claude-x")).toMatchObject({ result: "passed" });
    await service.ensureToolCheck(made.id, "claude-x", session);
    expect(api.calls).toHaveLength(2);
  });

  it("never throws", async () => {
    const { service } = await anthropic([passed]);
    await expect(service.ensureToolCheck("con_missing", "m", session)).resolves.toBeUndefined();
  });
});

describe("a server without a model list", () => {
  async function host() {
    const api = provider(null, [
      compatiblePassed,
      { body: { choices: [{ message: { content: "42" }, finish_reason: "stop" }] } },
    ]);
    const env = await connectionEnv(api.fetch);
    dispose = env.dispose;
    const made = await env.service.create({
      name: "Host",
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:8000/v1",
    });
    await env.service.update(made.id, { manualModels: ["model-a", "model-b"] });
    return { ...env, made };
  }

  it("is verified by a hand-entered model that passes, and stays verified when listed again", async () => {
    const { service, made } = await host();
    expect(service.get(made.id).level).toBe("configured");
    const verified = await service.checkModel(made.id, "model-a");
    expect(verified.level).toBe("verified");
    expect(verified.lastCheck?.message).toMatch(/model-a passed the tool-call check/);
    // "Check now" lists again: still no list, still verified by the check.
    const listed = await service.check(made.id);
    expect(listed.level).toBe("verified");
    expect(listed.models.map((m) => m.id)).toEqual(["model-a", "model-b"]);
  });

  it("drops below verified once no model passes", async () => {
    const { service, made } = await host();
    await service.checkModel(made.id, "model-a");
    // The passing model removed by hand: nothing proves it works now.
    const removed = await service.update(made.id, { manualModels: ["model-b"] });
    expect(removed.level).toBe("configured");
    expect(removed.lastCheck?.message).toMatch(/None of its models has passed/);
  });

  it("stays verified, and runs sessions, when its only passing model fails a later check", async () => {
    const { service, made } = await host();
    await service.checkModel(made.id, "model-a"); // passes
    const rechecked = await service.checkModel(made.id, "model-a"); // now answers in text
    expect(checkOf(rechecked, "model-a")).toMatchObject({ result: "failed" });
    // A model that fails is allowed with a warning, so its server stays usable.
    expect(rechecked.level).toBe("verified");
    expect(
      service.sessionConnection({
        id: "s1",
        connectionId: made.id,
        role: "agent",
        projectId: null,
        model: "model-a",
      }),
    ).toMatchObject({ connectionId: made.id, models: ["model-a", "model-b"] });
    expect((await service.check(made.id)).level).toBe("verified");
  });

  it("isn't kept verified by a model only its old list had", async () => {
    let lists = true;
    const fetchStub = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/models")) {
        return lists
          ? Response.json({ data: [{ id: "model-l" }] })
          : new Response("{}", { status: 404 });
      }
      return Response.json(compatiblePassed.body);
    }) as typeof fetch;
    const env = await connectionEnv(fetchStub);
    dispose = env.dispose;
    const made = await env.service.create({
      name: "Host",
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:8000/v1",
    });
    await env.service.checkModel(made.id, "model-l");
    lists = false;
    const relisted = await env.service.check(made.id);
    expect(relisted.models).toEqual([]);
    expect(relisted.level).toBe("configured");
  });

  it("stays unverified while its models don't pass", async () => {
    const { service, made } = await host();
    await service.checkModel(made.id, "model-a"); // passes (first answer)
    await service.update(made.id, { manualModels: ["model-b"] });
    const failed = await service.checkModel(made.id, "model-b");
    expect(checkOf(failed, "model-b")).toMatchObject({ result: "failed" });
    expect(failed.level).toBe("configured");
  });
});
