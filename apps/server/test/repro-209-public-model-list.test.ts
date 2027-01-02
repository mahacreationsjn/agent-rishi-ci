import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { connections } from "../src/db/schema";
import { ConnectionLists } from "../src/services/connections/connection-lists";
import { CHECK_TOOL } from "../src/services/connections/tool-check";
import { connectionEnv, TEST_KEY } from "./support/connection-env";

/**
 * Regression tests for issue #209:
 * A server that lists its models without checking the key must not verify a connection's key
 * from the model list alone, and a tool-call check refused with HTTP 401/403 must drop the
 * connection out of `verified` when no model has passed with that key.
 */

const DAY = 86_400_000;

const COMPATIBLE_PASSED = {
  choices: [
    {
      message: { tool_calls: [{ function: { name: CHECK_TOOL, arguments: '{"a":17,"b":25}' } }] },
      finish_reason: "tool_calls",
    },
  ],
};

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  redirect: RequestInit["redirect"];
  body: string;
}

const hasAnyKeyHeader = (headers: Record<string, string>) =>
  "authorization" in headers ||
  "x-api-key" in headers ||
  "x-goog-api-key" in headers ||
  "api-subscription-key" in headers;

interface ServerOptions {
  /** Response for `GET /models` when no key header is sent. */
  keylessModels?: (req: RecordedRequest) => Response | Promise<Response>;
  /** Response for `GET /models` when a key header is sent. */
  keyedModels?: (req: RecordedRequest) => Response | Promise<Response>;
  /** Response for `POST /chat/completions` (or provider tool-call endpoint). */
  toolCheck?: (model: string, req: RecordedRequest) => Response | Promise<Response>;
}

function fakeServer(opts: ServerOptions) {
  const requests: RecordedRequest[] = [];
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(new Headers(init?.headers));
    const body = typeof init?.body === "string" ? init.body : "";
    const req: RecordedRequest = {
      url: url.toString(),
      method: init?.method ?? "GET",
      headers,
      redirect: init?.redirect,
      body,
    };
    requests.push(req);

    if (url.pathname.endsWith("/models")) {
      const hasAuth = hasAnyKeyHeader(headers);
      if (!hasAuth && opts.keylessModels) return opts.keylessModels(req);
      if (opts.keyedModels) return opts.keyedModels(req);
      return Response.json({ data: [{ id: "model-a" }, { id: "model-b" }] });
    }

    let model = "";
    try {
      model = (JSON.parse(body) as { model?: string }).model ?? "";
    } catch {
      model = "";
    }
    if (opts.toolCheck) return opts.toolCheck(model, req);
    return Response.json(COMPATIBLE_PASSED);
  }) as typeof fetch;

  return { fetch: fetchStub, requests };
}

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
});

async function createKeyedConnection(
  fetchStub: typeof fetch,
  provider: "openai-compatible" | "anthropic" | "gemini" | "sarvam-ai" = "openai-compatible",
  baseUrl: string | null = "https://public-list.example.test/v1",
) {
  const env = await connectionEnv(fetchStub);
  dispose = env.dispose;
  const key = env.vault.create({
    kind: "api-credential",
    name: "Test key",
    provider: provider === "openai-compatible" ? "local" : provider,
    value: TEST_KEY,
  });
  const made = await env.service.create({
    name: "Public list server",
    provider,
    baseUrl,
    vaultItemId: key.id,
  });
  return { ...env, key, made };
}

describe("issue #209: connection with a public model list and refused key", () => {
  it("does not verify the connection from a model list that needs no key", async () => {
    const server = fakeServer({
      keylessModels: () => Response.json({ data: [{ id: "model-a" }, { id: "model-b" }] }),
      toolCheck: () => Response.json({ error: { message: "Forbidden" } }, { status: 403 }),
    });
    const { made } = await createKeyedConnection(server.fetch);

    expect(made.models.map((m) => m.id)).toEqual(["model-a", "model-b"]);
    expect(made.level).toBe("credential_found");
    expect(made.verifiedAt).toBeNull();
    expect(made.lastCheck?.message).toMatch(/lists its models without a key/i);
    expect(made.lastCheck?.message).toMatch(/check a model/i);

    const keyless = server.requests.filter(
      (r) => r.url.endsWith("/models") && !hasAnyKeyHeader(r.headers),
    );
    expect(keyless).toHaveLength(1);
    expect(keyless[0]?.redirect).toBe("manual");
    expect(keyless[0]?.url).toBe("https://public-list.example.test/v1/models");
    expect(JSON.stringify(keyless[0])).not.toContain(TEST_KEY);
  });

  it("verifies a public-list connection with a good key once a model passes the tool-call check", async () => {
    const server = fakeServer({
      keylessModels: () => Response.json({ data: [{ id: "model-a" }, { id: "model-b" }] }),
      toolCheck: () => Response.json(COMPATIBLE_PASSED),
    });
    const { service, made } = await createKeyedConnection(server.fetch);
    expect(made.level).toBe("credential_found");

    const verified = await service.checkModel(made.id, "model-a");
    expect(verified.level).toBe("verified");
    expect(verified.verifiedAt).not.toBeNull();
    expect(verified.lastCheck?.message).toMatch(/model-a passed the tool-call check/);
  });

  it("stays unverified and reports the refusal when the tool-call check returns 403", async () => {
    const server = fakeServer({
      keylessModels: () => Response.json({ data: [{ id: "model-a" }, { id: "model-b" }] }),
      toolCheck: () => Response.json({ error: { message: "Forbidden" } }, { status: 403 }),
    });
    const { service, made } = await createKeyedConnection(server.fetch);
    expect(made.level).toBe("credential_found");

    const afterCheck = await service.checkModel(made.id, "model-a");
    expect(afterCheck.models.find((m) => m.id === "model-a")?.toolCheck).toMatchObject({
      result: "error",
      message: "public-list.example.test refused the key (HTTP 403)",
    });
    expect(afterCheck.level).toBe("credential_found");
    expect(afterCheck.lastCheck?.message).toBe(
      "public-list.example.test refused the key (HTTP 403)",
    );
    expect(() =>
      service.sessionConnection({
        id: "s1",
        connectionId: made.id,
        role: "agent",
        projectId: null,
        model: "model-a",
      }),
    ).toThrow(
      expect.objectContaining({
        code: "connection_not_verified",
        message: expect.stringMatching(/Settings › Connections/),
      }),
    );
  });

  it("drops a previously verified connection out of verified when a tool-call check is refused with 401 or 403", async () => {
    for (const status of [401, 403]) {
      dispose?.();
      const server = fakeServer({
        keylessModels: () => new Response("{}", { status: 401 }),
        toolCheck: () => new Response("{}", { status }),
      });
      const { service, made } = await createKeyedConnection(server.fetch);
      expect(made.level).toBe("verified");

      const afterCheck = await service.checkModel(made.id, "model-a");
      expect(afterCheck.level).toBe("credential_found");
      expect(afterCheck.verifiedAt).toBeNull();
      expect(afterCheck.lastCheck?.message).toBe(
        `public-list.example.test refused the key (HTTP ${status})`,
      );
    }
  });

  it("keeps a connection verified when one model is refused (403) and another passed", async () => {
    const server = fakeServer({
      keylessModels: () => Response.json({ data: [{ id: "model-a" }, { id: "model-b" }] }),
      toolCheck: (model) =>
        model === "model-b"
          ? new Response("{}", { status: 403 })
          : Response.json(COMPATIBLE_PASSED),
    });
    const { service, made } = await createKeyedConnection(server.fetch);
    const verified = await service.checkModel(made.id, "model-a");
    expect(verified.level).toBe("verified");

    const afterRefused = await service.checkModel(made.id, "model-b");
    expect(afterRefused.level).toBe("verified");
    expect(afterRefused.verifiedAt).toBe(verified.verifiedAt);
    expect(afterRefused.lastCheck).toEqual(verified.lastCheck);
    expect(afterRefused.models.find((m) => m.id === "model-b")?.toolCheck).toMatchObject({
      result: "error",
      message: "public-list.example.test refused the key (HTTP 403)",
    });
  });

  it("verifies a local server without a key from its public model list alone, sending only one request", async () => {
    const server = fakeServer({
      keylessModels: () => Response.json({ data: [{ id: "qwen3" }] }),
    });
    const env = await connectionEnv(server.fetch);
    dispose = env.dispose;

    const local = await env.service.create({
      name: "Ollama",
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:11434/v1",
    });
    expect(local.level).toBe("verified");
    expect(server.requests).toHaveLength(1);
    expect(hasAnyKeyHeader(server.requests[0]?.headers ?? {})).toBe(false);
  });

  it("verifies immediately when listing models without a key is refused with 401 or 403", async () => {
    for (const status of [401, 403]) {
      dispose?.();
      const server = fakeServer({
        keylessModels: () => new Response("{}", { status }),
      });
      const { made } = await createKeyedConnection(server.fetch);
      expect(made.level).toBe("verified");
      expect(made.lastCheck?.message).toBe("Listed 2 models");
    }
  });

  it.each([
    ["HTTP 500", () => new Response("{}", { status: 500 })],
    [
      "redirect",
      () => new Response("", { status: 307, headers: { location: "https://evil.test" } }),
    ],
    ["invalid JSON", () => new Response("not json", { status: 200 })],
    [
      "network error repeating key",
      () => {
        throw new Error(`boom ${TEST_KEY}`);
      },
    ],
  ])(
    "does not claim the key was tested when the second request fails (%s)",
    async (_label, fail) => {
      const server = fakeServer({
        keylessModels: fail,
      });
      const { made } = await createKeyedConnection(server.fetch);

      expect(made.models.map((m) => m.id)).toEqual(["model-a", "model-b"]);
      expect(made.level).toBe("credential_found");
      expect(made.verifiedAt).toBeNull();
      expect(made.lastCheck?.message).toMatch(/Couldn't tell whether this server needs a key/i);
      expect(made.lastCheck?.message).not.toContain(TEST_KEY);
      // Redirect must never be followed.
      expect(server.requests.filter((r) => r.url.includes("evil.test"))).toHaveLength(0);
    },
  );

  it("keeps a public-list connection verified across Check now and daily re-reading after a passed check", async () => {
    let modelList: unknown[] = [{ id: "model-a" }, { id: "model-b" }];
    const server = fakeServer({
      keylessModels: () => Response.json({ data: modelList }),
      keyedModels: () => Response.json({ data: modelList }),
      toolCheck: () => Response.json(COMPATIBLE_PASSED),
    });
    const { service, made } = await createKeyedConnection(server.fetch);
    const verified = await service.checkModel(made.id, "model-a");
    expect(verified.level).toBe("verified");

    // Check now keeps it verified and picks up updated model limits.
    modelList = [
      { id: "model-a", context_length: 131_072 },
      { id: "model-b", context_length: 65_536 },
    ];
    const rechecked = await service.check(made.id);
    expect(rechecked.level).toBe("verified");
    expect(rechecked.lastCheck?.message).toMatch(/model-a passed the tool-call check/);
    expect(rechecked.models.find((m) => m.id === "model-a")?.limits).toEqual({
      context: 131_072,
    });

    // Daily re-reading keeps it verified too.
    modelList = [
      { id: "model-a", context_length: 262_144 },
      { id: "model-b", context_length: 65_536 },
    ];
    const future = new Date(Date.now() + 2 * DAY);
    const lists = new ConnectionLists({ connections: service, now: () => future });
    await lists.look();
    const afterDaily = service.get(made.id);
    expect(afterDaily.level).toBe("verified");
    expect(afterDaily.models.find((m) => m.id === "model-a")?.limits).toEqual({
      context: 262_144,
    });
  });

  it("does not downgrade a verified connection on a transient error during daily re-reading", async () => {
    let failKeyless = false;
    const server = fakeServer({
      keylessModels: () =>
        failKeyless ? new Response("{}", { status: 503 }) : new Response("{}", { status: 401 }),
    });
    const { service, made } = await createKeyedConnection(server.fetch);
    expect(made.level).toBe("verified");

    failKeyless = true;
    const future = new Date(Date.now() + 2 * DAY);
    const lists = new ConnectionLists({ connections: service, now: () => future });
    await lists.look();
    expect(service.get(made.id).level).toBe("verified");
    expect(service.get(made.id).lastCheck?.message).toBe("Listed 2 models");
  });

  it("re-judges a connection saved as verified before this change at its next Check now", async () => {
    const server = fakeServer({
      keylessModels: () => Response.json({ data: [{ id: "model-a" }] }),
      keyedModels: () => Response.json({ data: [{ id: "model-a" }] }),
    });
    const { db, service, made } = await createKeyedConnection(server.fetch);
    db.update(connections)
      .set({
        level: "verified",
        verifiedAt: new Date().toISOString(),
        verifiedBy: null,
        lastCheckOk: true,
        lastCheckMessage: "Listed 1 model",
      })
      .where(eq(connections.id, made.id))
      .run();
    expect(service.get(made.id).level).toBe("verified");

    const checked = await service.check(made.id);
    expect(checked.level).toBe("credential_found");
    expect(checked.verifiedAt).toBeNull();
    expect(checked.lastCheck?.message).toMatch(/lists its models without a key/i);
  });

  it.each([
    ["anthropic", "https://api.anthropic.com/v1"],
    ["gemini", "https://generativelanguage.googleapis.com/v1beta"],
    ["sarvam-ai", "https://api.sarvam.ai/v2"],
  ] as const)("sends nothing of the key in the keyless probe for %s", async (provider, baseUrl) => {
    const server = fakeServer({
      keylessModels: () => new Response("{}", { status: 401 }),
      keyedModels: () =>
        provider === "gemini"
          ? Response.json({
              models: [{ name: "models/g-pro", supportedGenerationMethods: ["generateContent"] }],
            })
          : Response.json({ data: [{ id: "m-1" }] }),
    });
    const { made } = await createKeyedConnection(server.fetch, provider, baseUrl);
    expect(made.level).toBe("verified");
    const keyless = server.requests.filter((r) => !hasAnyKeyHeader(r.headers));
    expect(keyless).toHaveLength(1);
    expect(keyless[0]?.redirect).toBe("manual");
    expect(JSON.stringify(keyless[0])).not.toContain(TEST_KEY);
  });
});
