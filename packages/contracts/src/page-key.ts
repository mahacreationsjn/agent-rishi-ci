/**
 * The page key (§15): what a signed-in browser proves next to its cookie. A cookie belongs to a
 * host, not to a port, so every local server the user opens is shown it; the key is handed once
 * to Agent Rishi's own page, which keeps it in its origin's storage, where no other port sees it.
 */

/** Header that carries the page key on `/api` requests. */
export const PAGE_KEY_HEADER = "x-agent-rishi-page";

/** Name of the page key in the fragment of the page a sign-in link leads to. */
export const PAGE_KEY_FRAGMENT = "agent-rishi-page";

/** The subprotocol Agent Rishi's WebSockets speak; the server answers with this one alone. */
export const PAGE_SOCKET_PROTOCOL = "agent-rishi";
const PAGE_KEY_PROTOCOL = "agent-rishi.page.";

/** Subprotocols for a WebSocket from Agent Rishi's page: a browser can't add headers there. */
export function pageSocketProtocols(key: string | null): string[] {
  return key ? [PAGE_SOCKET_PROTOCOL, `${PAGE_KEY_PROTOCOL}${key}`] : [PAGE_SOCKET_PROTOCOL];
}

/** The page key in a `Sec-WebSocket-Protocol` header, if one is there. */
export function pageKeyOfProtocols(header: string | undefined): string | undefined {
  return header
    ?.split(",")
    .map((p) => p.trim())
    .find((p) => p.startsWith(PAGE_KEY_PROTOCOL))
    ?.slice(PAGE_KEY_PROTOCOL.length);
}
