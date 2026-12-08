import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { McpStdioTransport } from "../src/mcp/stdio-transport";
import { removeDir, tempDir } from "./helpers";

describe("McpStdioTransport with cross-spawn 8", () => {
  const dirs: string[] = [];
  const pids: number[] = [];

  afterEach(() => {
    for (const pid of pids.splice(0)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    for (const dir of dirs.splice(0)) {
      removeDir(dir);
    }
  });

  it("rejects and reports an error when the program does not exist", async () => {
    const errors: Error[] = [];
    const transport = new McpStdioTransport({
      command: "definitely-not-a-real-mcp-binary-xyz-9999",
      args: [],
      env: {},
      cwd: process.cwd(),
      onStderr: () => {},
    });
    transport.onerror = (err) => errors.push(err);

    await expect(transport.start()).rejects.toThrow();
    expect(transport.pid).toBeNull();
    expect(errors.length).toBeGreaterThanOrEqual(1);
  });

  it("spawns a program when the cwd and script path contain spaces", async () => {
    const base = tempDir("mcp-stdio-spaces-");
    dirs.push(base);
    const spacedDir = join(base, "dir with spaces");
    mkdirSync(spacedDir, { recursive: true });
    const scriptPath = join(spacedDir, "echo server.mjs");
    writeFileSync(
      scriptPath,
      [
        'import { createInterface } from "node:readline";',
        "const rl = createInterface({ input: process.stdin });",
        'rl.on("line", (line) => {',
        '  process.stdout.write(line + "\\n");',
        "});",
      ].join("\n"),
    );

    const received: JSONRPCMessage[] = [];
    const transport = new McpStdioTransport({
      command: process.execPath,
      args: [scriptPath],
      env: {},
      cwd: spacedDir,
      onStderr: () => {},
    });
    transport.onmessage = (msg) => received.push(msg);

    await transport.start();
    expect(transport.pid).toEqual(expect.any(Number));
    if (transport.pid !== null) pids.push(transport.pid);

    const ping: JSONRPCMessage = { jsonrpc: "2.0", id: 1, method: "ping" };
    await transport.send(ping);
    await expect.poll(() => received.length, { timeout: 3000 }).toBe(1);
    expect(received[0]).toEqual(ping);
    await transport.close();
  });
});
