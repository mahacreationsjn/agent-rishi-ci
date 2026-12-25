import { REDACTED } from "@agent-rishi/contracts";

/**
 * Agent Rishi's own secrets that this process holds: the install token and the runners' tokens. What
 * an agent printed of them stays out of the event log, like a Vault value.
 */
const own = new Set<string>();

export function hideOwnSecret(secret: string): void {
  if (secret.length >= 16) own.add(secret);
}

export const ownSecrets = (): Iterable<string> => own;

/** The tokens of sessions' MCP access, browsers and signed-in devices, known by their form. */
const TOKENS = /\bcd[lms]_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g;

export const hideOwnTokens = (text: string): string =>
  text.includes("cd") ? text.replace(TOKENS, REDACTED) : text;
