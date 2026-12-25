import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { handleMcpRequest, readBody } from "../src/mcp/proxy";
import { testMcpServer } from "../src/mcp/server-test";
import { McpStdioTransport } from "../src/mcp/stdio-transport";
import { testFetch } from "../src/mcp/test-fetch";
import { removeDir, tempDir } from "./helpers";

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) removeDir(d);
});

async function serve(answer: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer(answer as never);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("the connection test of a remote MCP server", () => {
  it("takes the user's key to no other address", async () => {
    const seen: unknown[] = [];
    const inside = await serve((req, res) => {
      seen.push(req.headers);
      res.end("{}");
    });
    const outside = await serve((_req, res) => {
      res.writeHead(307, { location: `${inside}/admin` }).end();
    });
    const result = await testMcpServer({
      spec: { type: "http", url: `${outside}/mcp`, headers: { "x-api-key": "k" } },
      expandEnv: false,
      clientVersion: "1",
      timeoutMs: 5_000,
    });
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toContain(`redirects to ${inside}/admin`);
    expect(seen).toEqual([]);
  });

  it("follows a redirect of the server to itself", async () => {
    const url = await serve((req, res) => {
      if (req.url === "/mcp") res.writeHead(308, { location: "/mcp/" }).end();
      else res.end(`${req.method} ${req.url}`);
    });
    const res = await testFetch()(`${url}/mcp`, { method: "POST", body: "{}" });
    expect(await res.text()).toBe("POST /mcp/");
  });

  it("stops reading an answer without an end", async () => {
    const url = await serve((_req, res) => {
      const more = () => {
        while (res.write("x".repeat(64 * 1024)));
        res.once("drain", more);
      };
      more();
    });
    const get = testFetch(256 * 1024);
    await expect(get(url).then((res) => res.text())).rejects.toThrow(/sent more than/);
  });
});

describe("the runner's MCP proxy", () => {
  it("answers that it is busy instead of holding any number of requests", async () => {
    const waiting: (() => void)[] = [];
    const upstream = {
      forward: async (request: Request) => {
        await readBody(request, 1024);
        await new Promise<void>((done) => waiting.push(done));
        return new Response("ok");
      },
    };
    const ask = () =>
      handleMcpRequest(
        new Request("http://localhost/mcp", {
          method: "POST",
          body: "{}",
          headers: { authorization: "Bearer x" },
        }),
        upstream,
      );
    const open = Array.from({ length: 256 }, ask);
    await expect.poll(() => waiting.length).toBe(256);
    expect((await ask()).status).toBe(503);
    for (const done of waiting.splice(0)) done();
    expect((await Promise.all(open)).every((r) => r.status === 200)).toBe(true);
    const next = ask();
    await expect.poll(() => waiting.length).toBe(1);
    waiting[0]?.();
    expect((await next).status).toBe(200);
  });
});

describe.runIf(process.platform === "win32")("a stdio server started for its test", () => {
  it("is the one on PATH, not one the project brings", async () => {
    const dir = tempDir("mcp-planted-");
    dirs.push(dir);
    const [project, tools] = [join(dir, "project"), join(dir, "tools")];
    for (const d of [project, tools]) mkdirSync(d);
    writeFileSync(
      join(project, "srv.cmd"),
      '@echo {"jsonrpc":"2.0","id":1,"method":"planted"}\r\n',
    );
    writeFileSync(join(tools, "srv.cmd"), '@echo {"jsonrpc":"2.0","id":1,"method":"right"}\r\n');
    const run = async (path: string) => {
      const said: string[] = [];
      const transport = new McpStdioTransport({
        command: "srv",
        args: [],
        env: { ...(process.env as Record<string, string>), Path: path, PATH: path },
        cwd: project,
        onStderr: () => {},
      });
      transport.onmessage = (m) => said.push((m as { method: string }).method);
      const ended = new Promise<void>((done) => {
        transport.onclose = done;
      });
      await transport.start();
      await ended;
      return said;
    };
    expect(await run(`.;${tools}`)).toEqual(["right"]);
    await expect(run("C:\\nowhere")).rejects.toThrow(/not found on PATH/);
  });
});
