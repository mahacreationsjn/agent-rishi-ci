import type { SessionOptions } from "@agent-rishi/contracts";
import { startConnectionProxy } from "../opencode/connection-proxy";

/** What Claude Code has for a key: it asks for one, and the proxy puts the real one in its place. */
const PLACEHOLDER = "agent-rishi-adds-the-key";

/** What `withConnection` and Agent Rishi set themselves; anything else came from the Vault. */
const OWN = /^(?:CI$|ANTHROPIC_|CLAUDE_)/;

/** What Claude Code turns off by itself at an address that isn't Anthropic's own. */
const AS_DIRECT = {
  ENABLE_TOOL_SEARCH: "true",
  CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING: "1",
};

/**
 * A connection's key kept out of Claude Code's process, where the CLI's own way of keeping it from
 * the agent's commands (`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`) does harm:
 * - It drops every variable that looks like a credential, so the Vault's environment secrets the
 *   session was granted (`NPM_TOKEN`, a `DATABASE_URL` with a password) wouldn't arrive.
 * - On Linux it also runs commands in a sandbox. Without `socat` none runs, and it leaves empty
 *   files in the user's home, a `.bash_profile` among them, which hides their `.profile` from every
 *   later login.
 *
 * There the CLI gets a loopback address instead, which adds the key (`startConnectionProxy`). Its
 * commands can reach the service through it while the session is open, but never read the key.
 */
export async function withoutKey(
  opts: SessionOptions,
  platform: NodeJS.Platform = process.platform,
): Promise<{ opts: SessionOptions; close?: () => Promise<void> }> {
  const key = opts.apiConnection?.key;
  const address = opts.env?.ANTHROPIC_BASE_URL;
  const secrets = Object.keys(opts.env ?? {}).some((name) => !OWN.test(name));
  if (!key || !address || (platform !== "linux" && !secrets)) return { opts };
  const proxy = await startConnectionProxy(address, key, fetch, "x-api-key");
  const { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: _scrub, ...env } = opts.env ?? {};
  const direct = new URL(address).hostname === "api.anthropic.com" ? AS_DIRECT : {};
  return {
    opts: {
      ...opts,
      env: { ...direct, ...env, ANTHROPIC_API_KEY: PLACEHOLDER, ANTHROPIC_BASE_URL: proxy.url },
    },
    close: () => proxy.close(),
  };
}
