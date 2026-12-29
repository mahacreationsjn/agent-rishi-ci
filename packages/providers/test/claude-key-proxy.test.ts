import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { SessionOptions } from "@agent-rishi/contracts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { withoutKeyOnLinux } from "../src/claude/key-proxy";
import { withConnection } from "../src/connection-launch";

/** Claude Code on a key, on Linux: the CLI never holds it, and isn't asked to sandbox commands. */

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

const launched = () =>
  withConnection("claude", {
    sessionId: "s1",
    role: "agent",
    cwd: import.meta.dirname,
    autonomy: "auto",
    mcpServers: [],
    additionalDirectories: [],
    planMode: false,
    env: { DATABASE_TOKEN: "kept" },
    apiConnection: { connectionId: "con_1", provider: "anthropic", baseUrl, key: KEY },
  } as SessionOptions);

it("gives the CLI a loopback address that adds the key, and nothing to sandbox for", async () => {
  const { opts, close } = await withoutKeyOnLinux(launched(), "linux");
  expect(JSON.stringify(opts.env)).not.toContain(KEY);
  expect(opts.env).not.toHaveProperty("CLAUDE_CODE_SUBPROCESS_ENV_SCRUB");
  expect(opts.env).toMatchObject({ DATABASE_TOKEN: "kept", ANTHROPIC_AUTH_TOKEN: "" });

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
});

it.each(["win32", "darwin"] as const)("changes nothing on %s", async (platform) => {
  const opts = launched();
  expect(await withoutKeyOnLinux(opts, platform)).toEqual({ opts });
  expect(opts.env?.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe("1");
});
