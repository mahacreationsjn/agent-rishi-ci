import type { SessionOptions } from "@agent-rishi/contracts";
import { startConnectionProxy } from "../opencode/connection-proxy";

/** What Claude Code has for a key: it asks for one, and the proxy puts the real one in its place. */
const PLACEHOLDER = "agent-rishi-adds-the-key";

/**
 * A connection's key kept out of Claude Code's process on Linux. Elsewhere the CLI holds it, and
 * `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` keeps it from the agent's commands. On Linux that setting also
 * runs every command in a sandbox: without `socat` none runs, and it leaves empty files in the
 * user's home, a `.bash_profile` among them, which hides their `.profile` from every later login.
 * So the CLI gets a loopback address instead, which adds the key (`startConnectionProxy`). Its
 * commands can reach the service through it while the session is open, but never read the key.
 */
export async function withoutKeyOnLinux(
  opts: SessionOptions,
  platform: NodeJS.Platform = process.platform,
): Promise<{ opts: SessionOptions; close?: () => Promise<void> }> {
  const key = opts.apiConnection?.key;
  const address = opts.env?.ANTHROPIC_BASE_URL;
  if (platform !== "linux" || !key || !address) return { opts };
  const proxy = await startConnectionProxy(address, key, fetch, "x-api-key");
  const { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: _sandbox, ...env } = opts.env ?? {};
  return {
    opts: {
      ...opts,
      env: { ...env, ANTHROPIC_API_KEY: PLACEHOLDER, ANTHROPIC_BASE_URL: proxy.url },
    },
    close: () => proxy.close(),
  };
}
