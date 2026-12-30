import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { answerModelReader } from "./answer-model";

/**
 * A loopback proxy that adds a connection's key to a CLI's requests: OpenCode's, and Claude Code's
 * on Linux (`claude/key-proxy.ts`). The key is then never in the OpenCode server's environment or
 * config. OpenCode passes its environment on to the stdio
 * MCP servers it starts, whose commands Agent Rishi's guard plugin doesn't see, so a key there
 * would reach them. Here OpenCode only knows the proxy's address, whose path holds a random
 * secret: anything else on the computer gets 404 without it.
 *
 * Each request goes to the connection's base URL (the path after the secret appended to it),
 * with `Authorization: Bearer <key>` in place of whatever OpenCode sent. Redirects aren't
 * followed (the key stays with the address the connection was verified at), bodies stream both
 * ways unchanged (only the model's name is read from an answer, `onModel`), and a failure answers 502 with a fixed message that never quotes the key.
 */
export interface ConnectionProxy {
  /** The base URL OpenCode's provider uses: `http://127.0.0.1:<port>/<secret>`. */
  readonly url: string;
  close(): Promise<void>;
}

/** Hop-by-hop headers, and the ones the proxy sets itself. */
const DROP_REQUEST = new Set([
  "host",
  "authorization",
  "api-key",
  "x-api-key",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "transfer-encoding",
  "upgrade",
  "content-length",
]);
/** `fetch` hands the body back decoded, so its encoding and length no longer apply. */
const DROP_RESPONSE = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-encoding",
  "content-length",
]);

export async function startConnectionProxy(
  baseUrl: string,
  key: string,
  fetchImpl: typeof fetch = fetch,
  /** The header the service takes the key in. */
  header: "authorization" | "x-api-key" = "authorization",
  /** The model each answer names, as it arrives; null for an answer that names none. */
  onModel?: (model: string | null) => void,
): Promise<ConnectionProxy> {
  const secret = randomBytes(24).toString("base64url");
  const prefix = `/${secret}`;
  const base = new URL(`${baseUrl.replace(/\/+$/, "")}/`);

  /**
   * The address for what follows the secret; undefined for one that isn't below the base URL
   * (`/../other`), where the key has no business.
   */
  function targetOf(rest: string): URL | undefined {
    const url = new URL(`${base.href.slice(0, -1)}${rest}`);
    const inside = `${url.pathname}/`.startsWith(base.pathname);
    return url.origin === base.origin && inside && !climbs(url.pathname) ? url : undefined;
  }
  const server = createServer((req, res) => {
    void forward(req, res).catch(() => fail(res));
  });

  async function forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = req.url ?? "/";
    if (path !== prefix && !path.startsWith(`${prefix}/`) && !path.startsWith(`${prefix}?`)) {
      res.writeHead(404).end();
      return;
    }
    const target = targetOf(path.slice(prefix.length));
    if (!target) {
      res.writeHead(404).end();
      return;
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || DROP_REQUEST.has(name.toLowerCase())) continue;
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
    headers.set(header, header === "authorization" ? `Bearer ${key}` : key);
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const upstream = await fetchImpl(target.href, {
      method: req.method ?? "GET",
      headers,
      redirect: "manual",
      signal: abort.signal,
      ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream, duplex: "half" } : {}),
    } as RequestInit);
    const out: Record<string, string> = {};
    upstream.headers.forEach((value, name) => {
      if (!DROP_RESPONSE.has(name.toLowerCase())) out[name] = value;
    });
    res.writeHead(upstream.status, out);
    if (!upstream.body) {
      res.end();
      return;
    }
    const body = Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream);
    body.on("error", () => res.destroy());
    if (onModel && upstream.ok && req.method === "POST") {
      const reader = answerModelReader(upstream.headers.get("content-type") ?? "", onModel);
      body.on("data", reader.push);
      body.on("end", reader.end);
    }
    body.pipe(res);
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}${prefix}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/** Whether a server that decodes the path (`..%2f`) would leave a folder in it. */
function climbs(pathname: string): boolean {
  try {
    return /(^|[\\/])\.\.([\\/]|$)/.test(decodeURIComponent(pathname));
  } catch {
    return true;
  }
}

function fail(res: ServerResponse): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(502, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: "Agent Rishi couldn't reach the connection" } }));
}
