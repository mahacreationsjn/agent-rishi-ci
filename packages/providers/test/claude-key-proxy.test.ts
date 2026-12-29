import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { SessionOptions } from "@agent-rishi/contracts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { withoutKey } from "../src/claude/key-proxy";
import { withConnection } from "../src/connection-launch";

/** Claude Code on a key, where its own scrubbing does harm: the CLI never holds the key. */

const KEY = "sk-ant-test-0123456789abcdef";
let seen: Array<{ url: string | undefined; key: unknown; auth: unknown }>;
let service: ReturnType<typeof createServer>;
let baseUrl: string;

beforeEach(async () => {
  seen = [];
  service = createServer((req, res) => {
    seen.push({
      url: req.url,
      key: req.headers["x-api-key"],
      auth: req.headers.authorization,
    });
    res.end("{}");
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", () => resolve()));
  baseUrl = `http://127.0.0.1:${(service.address() as AddressInfo).port}/v1`;
});
afterEach(() => {
  service.close();
});

const launched = (env: Record<string, string> = { DATABASE_TOKEN: "kept" }) =>
  withConnection("claude", {
    sessionId: "s1",
    role: "agent",
    cwd: import.meta.dirname,
    autonomy: "auto",
    mcpServers: [],
    additionalDirectories: [],
    planMode: false,
    env,
    apiConnection: { connectionId: "con_1", provider: "anthropic", baseUrl, key: KEY },
  } as SessionOptions);

it.each([
  ["linux", {}],
  ["linux", { DATABASE_TOKEN: "kept" }],
  ["win32", { DATABASE_TOKEN: "kept" }],
  ["darwin", { DATABASE_TOKEN: "kept" }],
] as const)(
  "gives the CLI an address that adds the key, and scrubs nothing (%s, %o)",
  async (platform, env) => {
    const { opts, close } = await withoutKey(launched(env), platform);
    expect(JSON.stringify(opts.env)).not.toContain(KEY);
    expect(opts.env).not.toHaveProperty("CLAUDE_CODE_SUBPROCESS_ENV_SCRUB");
    expect(opts.env).toMatchObject({ ...env, ANTHROPIC_AUTH_TOKEN: "" });

    const address = opts.env?.ANTHROPIC_BASE_URL as string;
    const placeholder = opts.env?.ANTHROPIC_API_KEY as string;
    const ask = (at: string) =>
      fetch(`${at}/v1/messages`, { method: "POST", headers: { "x-api-key": placeholder } });
    expect((await ask(address)).status).toBe(200);
    expect(seen).toEqual([{ url: "/v1/messages", key: KEY, auth: undefined }]);
    // Without the address's secret it answers nobody.
    expect((await ask(new URL(address).origin)).status).toBe(404);
    await close?.();
    await expect(ask(address)).rejects.toThrow();
    expect(seen).toHaveLength(1);
  },
);

it.each(["win32", "darwin"] as const)(
  "changes nothing without such secrets on %s",
  async (platform) => {
    const opts = launched({ CI: "true" });
    expect(await withoutKey(opts, platform)).toEqual({ opts });
    expect(opts.env?.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe("1");
  },
);
