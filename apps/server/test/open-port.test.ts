import { createServer, type Server } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { guardUpgrades } from "@agent-rishi/providers";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { limitBodies } from "../src/network/body-limits";
import { HttpListener } from "../src/network/listener";
import { closeToOthers, outsideProfile } from "../src/private-home";

const lan = () =>
  Object.values(networkInterfaces())
    .flatMap((all) => all ?? [])
    .find((a) => a.family === "IPv4" && !a.internal)?.address;

describe("the port the browser opens", () => {
  let listener: HttpListener | undefined;
  afterEach(() => listener?.close());

  const reach = (host: string, port: number) =>
    new Promise<boolean>((resolve) => {
      const socket = connect({ host, port, timeout: 2_000 }, () => {
        socket.destroy();
        resolve(true);
      });
      for (const end of ["error", "timeout"] as const) {
        socket.once(end, () => {
          socket.destroy();
          resolve(false);
        });
      }
    });

  it("is never free for another program while network access is switched", async () => {
    const http = createServer((_req, res) => res.end("ok"));
    const address = lan();
    listener = new HttpListener(http, () => (address ? [address, "203.0.113.7"] : []));
    const port = await listener.listen(0, "127.0.0.1");
    let taken = 0;
    let trying = true;
    const thief = (async () => {
      while (trying) {
        // A failed try ends before the event loop turns: without this nothing else would run.
        await new Promise((next) => setImmediate(next));
        await new Promise<void>((done) => {
          const other = createServer();
          other.once("error", () => done());
          other.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
            taken++;
            other.close(() => done());
          });
        });
      }
    })();
    for (const host of ["0.0.0.0", "127.0.0.1", "0.0.0.0"] as const) {
      await listener.rebind(host);
      expect(listener.host).toBe(host);
      expect(await reach("127.0.0.1", port)).toBe(true);
      if (address) expect(await reach(address, port)).toBe(host === "0.0.0.0");
    }
    trying = false;
    await thief;
    expect(taken).toBe(0);
  });
});

describe("a request before anyone signed in", () => {
  it("is read only as far as its route needs", async () => {
    const app = new Hono();
    limitBodies(app);
    app.post("/api/auth/sign-in", async (c) => c.json({ size: (await c.req.text()).length }));
    app.post("/api/sessions", async (c) => c.json({ size: (await c.req.text()).length }));
    const post = (path: string, body: string) => app.request(path, { method: "POST", body });
    expect((await post("/api/auth/sign-in", '{"password":"x"}')).status).toBe(200);
    expect((await post("/api/auth/sign-in", "x".repeat(20_000))).status).toBe(413);
    expect((await post("/api/sessions", "x".repeat(20_000))).status).toBe(200);
  });

  it("can't leave a socket behind that ends the process", async () => {
    let server: Server | undefined;
    const taken: string[] = [];
    try {
      server = createServer();
      server.on("upgrade", (req, socket: Socket) => {
        taken.push(req.headers.upgrade ?? "");
        socket.end();
      });
      guardUpgrades(server);
      await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
      const { port } = server.address() as AddressInfo;
      const ask = (protocol: string) =>
        new Promise<string>((resolve) => {
          let answer = "";
          const socket = connect(port, "127.0.0.1", () =>
            socket.write(
              `GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: ${protocol}\r\n\r\n`,
            ),
          );
          socket.on("data", (text) => {
            answer += text;
          });
          socket.on("error", () => undefined);
          socket.on("close", () => resolve(answer));
        });
      expect(await ask("h2c")).toContain("400 Bad Request");
      await ask("WebSocket");
      expect(taken).toEqual(["WebSocket"]);
    } finally {
      server?.close();
    }
  });
});

describe("a data folder outside the user's profile", () => {
  it("is left to the user, the system and administrators", () => {
    const profile = join("C:", "Users", "me");
    expect(outsideProfile(join(profile, ".agent-rishi"), profile)).toBe(false);
    expect(outsideProfile(join("D:", "data"), profile)).toBe(true);
    const args = closeToOthers("D:\\data", "PC\\me");
    expect(args).toContain("/inheritance:r");
    expect(args.filter((a) => a.includes("(F)") || a.endsWith("F"))).toHaveLength(3);
  });
});
