import { createHmac } from "node:crypto";
import { PAGE_KEY_HEADER, pageKeyOfProtocols } from "@agent-rishi/contracts";
import type { Context } from "hono";
import { tokensEqual } from "../token";

/**
 * The page key of a browser session (§15), made from its cookie's value and the install token:
 * whoever is shown the cookie, such as another local server the user opened, can't work it out.
 */
export function pageKeyFor(installToken: string, session: string): string {
  return createHmac("sha256", installToken).update(`page:${session}`).digest("base64url");
}

/** Whether a request carries the page key of `session`: in its header, or as a subprotocol. */
export function showsPageKey(
  c: Context,
  installToken: string,
  session: string | undefined,
): boolean {
  if (!session) return false;
  const shown =
    c.req.header(PAGE_KEY_HEADER) ?? pageKeyOfProtocols(c.req.header("sec-websocket-protocol"));
  return tokensEqual(shown, pageKeyFor(installToken, session));
}
