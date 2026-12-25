import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

/** A sign-in is a password; anyone who reaches the port may send one. */
const AUTH_BYTES = 8 * 1024;
/** The largest request the app makes: a message with its attachments. */
const API_BYTES = 200 * 1024 * 1024;
/** An agent's tool call, with a file in it. */
const MCP_BYTES = 64 * 1024 * 1024;

const tooLarge = (c: Context) =>
  c.json({ error: { code: "too_large", message: "The request is too large" } }, 413);

/**
 * No request is read beyond what its route can need: a body is held in memory before anything looks
 * at it, and a sign-in's before anyone has signed in.
 */
export function limitBodies(app: Hono): void {
  app.use("/api/auth/*", bodyLimit({ maxSize: AUTH_BYTES, onError: tooLarge }));
  app.use("/api/*", bodyLimit({ maxSize: API_BYTES, onError: tooLarge }));
  app.use("/mcp", bodyLimit({ maxSize: MCP_BYTES, onError: tooLarge }));
}
