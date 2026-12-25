import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "@agent-rishi/server";
import { afterEach, expect, it, vi } from "vitest";
import { parseCli } from "../src/args";
import { runCommand } from "../src/commands";

vi.mock("@agent-rishi/server", { spy: true });
const home = mkdtempSync(join(tmpdir(), "agent-rishi-cli-token-"));
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

it("doesn't pass off a new token as working while the server still takes the old one", async () => {
  const health = { ok: true, name: "agent-rishi", version: "1", uptimeSec: 1, startedAt: "" };
  const server = createServer((_req, res) => res.end(JSON.stringify(health)));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const lock = { pid: process.pid, port, version: "1", startedAt: new Date().toISOString() };
  writeFileSync(join(home, "server.json"), JSON.stringify(lock));
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const args = ["--home", home, "--no-open"];
    expect(await runCommand(args, parseCli(args))).toBe(1);
    expect(error.mock.calls.join()).toContain("agent-rishi stop");
    expect(log.mock.calls.join()).not.toContain("?token=");
    expect(startServer).not.toHaveBeenCalled();
  } finally {
    server.close();
  }
});
