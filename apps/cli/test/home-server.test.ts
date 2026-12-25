import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHome, ensureInstallToken, startServer } from "@agent-rishi/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { networkCommand, passwordCommand } from "../src/network-command";
import { launchPage } from "../src/open-browser";
import { homeServer } from "../src/running";

let home: string;
let said: string[];
const open: Array<{ close(): unknown }> = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agent-rishi-cli-server-"));
  said = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void said.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void said.push(a.join(" ")));
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of open.splice(0)) await s.close();
  rmSync(home, { recursive: true, force: true });
});

/** A lock that names this process, as a server that writes one when it starts. */
function lock(port: number, startedAt = new Date()): void {
  const body = { pid: process.pid, port, version: "0.1.0", startedAt: startedAt.toISOString() };
  writeFileSync(ensureHome(home).serverLock, JSON.stringify(body));
}

async function listen(answer: Parameters<typeof createServer>[1]): Promise<number> {
  const server: Server = createServer(answer as never);
  open.push({ close: () => server.close() });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return (server.address() as AddressInfo).port;
}

const processStarted = () => new Date(Date.now() - process.uptime() * 1000 + 1_000);

describe("the server the CLI talks to", () => {
  it("is the one that proves to have the home's token, and the browser's page goes once used", async () => {
    const paths = ensureHome(home);
    const token = ensureInstallToken(paths.token);
    const server = await startServer({
      port: 0,
      dataDir: home,
      token,
      runner: false,
      secrets: "memory",
      checkSetupOnStart: false,
    });
    open.push(server);
    expect(await homeServer(paths)).toMatchObject({ kind: "running", token });

    launchPage(home, server.launchUrl);
    expect(existsSync(join(home, "launch.html"))).toBe(true);
    await fetch(server.launchUrl, { redirect: "manual" });
    expect(existsSync(join(home, "launch.html"))).toBe(false);

    // Another device is told nothing it could use.
    const res = await fetch(`${server.url}/api/health?nonce=short`);
    expect(await res.json()).not.toHaveProperty("proof");
  });

  it("is never told the token by a port that only looks like it", async () => {
    const paths = ensureHome(home);
    const token = ensureInstallToken(paths.token);
    const seen: string[] = [];
    const port = await listen((req, res) => {
      seen.push(`${req.url} ${req.headers.authorization ?? ""}`);
      res.end(JSON.stringify({ ok: true, name: "agent-rishi", version: "9", uptimeSec: 1 }));
    });
    lock(port, processStarted());
    expect(await homeServer(paths)).toMatchObject({ kind: "unclear", why: "unproven" });
    // A device is to be signed out: said to have failed, and the file isn't touched beside a server.
    expect(await passwordCommand(home, { generate: true })).toBe(1);
    expect(await networkCommand(home, "off")).toBe(1);
    expect(said.join("\n")).toMatch(/can't prove/);
    expect(said.join("\n")).not.toMatch(/signed out/);
    expect(existsSync(paths.remoteAccess)).toBe(false);
    expect(seen.length).toBe(3);
    expect(seen.join()).not.toContain(token);
  });

  it("isn't changed behind its back while it is busy", async () => {
    const paths = ensureHome(home);
    ensureInstallToken(paths.token);
    lock(await listen(() => {}), processStarted());
    expect(await homeServer(paths, 300)).toMatchObject({ kind: "unclear", why: "busy" });
  });

  it("is gone when nobody listens, or its pid is another process's by now", async () => {
    const paths = ensureHome(home);
    ensureInstallToken(paths.token);
    lock(1);
    expect(await homeServer(paths)).toEqual({ kind: "none" });
    lock(await listen((_req, res) => res.end("{}")), new Date(Date.now() - 86_400_000));
    expect(await homeServer(paths)).toEqual({ kind: "none" });
  });

  it.skipIf(process.platform === "win32")("keeps the home to its user", () => {
    expect(statSync(ensureHome(home).home).mode & 0o777).toBe(0o700);
  });
});
