import type { WSContext } from "hono/ws";

/** Bytes handed to a socket that haven't gone out yet. */
export function buffered(ws: WSContext): number {
  const raw = ws.raw as { bufferedAmount?: number } | undefined;
  return raw?.bufferedAmount ?? 0;
}
