import type { Server } from "node:http";
import { describe, expect, it } from "vitest";
import { createMcpHandler } from "../src/mcp/endpoint";
import { ToolRegistry } from "../src/mcp/registry";
import { startSession } from "../src/mcp/tools/pm/sessions";
import { createFactoryEnv } from "./support/factory-env";

let _server: Server | undefined;

describe("MCP endpoint static tool schema preservation (M1/M2)", () => {
  it("keeps tools/list identical across turns when runner availability mutates", async () => {
    const env = createFactoryEnv({ providers: ["fake"] });
    try {
      const registry = new ToolRegistry([startSession as never], {
        factory: env.factory,
        connections: { list: () => [] },
      } as never);
      const tokens = {
        verify: () => ({
          jti: "j1",
          role: "pm" as const,
          projectId: env.project.id,
          sessionId: "pm-1",
        }),
      };
      const handler = createMcpHandler({ tokens: tokens as never, registry });

      const req = () =>
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: {
            authorization: "Bearer ok",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });

      const first = await (await handler(req())).text();
      // Simulate runner provider disappearing between turns; static tools/list must stay unchanged.
      env.detected.fake = { installed: false, loggedIn: null, issues: [] };
      const second = await (await handler(req())).text();

      expect(first).toBe(second);
      expect(first).not.toContain("Loaded providers when this list was made");
    } finally {
      await env.close();
    }
  });
});
