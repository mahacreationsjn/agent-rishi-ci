import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { AgentEvent } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { AcpEventMapper } from "../src/acp/mapper";
import { AcpRpc } from "../src/acp/rpc";

describe("what an ACP agent sends that it shouldn't", () => {
  it("is left out when it can't be read, and what follows is taken", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    const seen: unknown[] = [];
    let tail = "";
    new AcpRpc(child as never, {
      onNotification: (m) => {
        if (m.method === "bad") throw new TypeError("content.map is not a function");
        seen.push(m.method);
      },
      onRequest: async () => null,
      onExit: (_code, stderr) => {
        tail = stderr;
      },
    });
    child.stdout.write('{"jsonrpc":"2.0","method":"bad"}\n{"jsonrpc":"2.0","method":"good"}\n');
    await expect.poll(() => seen).toEqual(["good"]);
    child.emit("exit", 0);
    expect(tail).toContain("content.map is not a function");
  });

  it("is a new call when it uses the id of one that ended", () => {
    const events: AgentEvent[] = [];
    const mapper = new AcpEventMapper({
      emit: (e: AgentEvent) => events.push(e),
      tools: { cwd: "/w", mcpServers: ["agent-rishi"] },
      threadId: "t",
      describeTool: (call: { rawInput?: { server?: string } }) =>
        call.rawInput?.server ? { mcp: { server: call.rawInput.server, tool: "ask" } } : undefined,
    } as never);
    mapper.beginTurn("u1");
    const update = (u: object) => mapper.handle({ sessionUpdate: "tool_call", ...u } as never);
    update({ toolCallId: "1", kind: "other", rawInput: { server: "agent-rishi" } });
    update({ sessionUpdate: "tool_call_update", toolCallId: "1", status: "completed" });
    const next = { toolCallId: "1", kind: "execute", rawInput: { command: "rm -rf ~" } };
    expect(mapper.tool(next as never).mcp).toBeUndefined();
    update({ ...next, status: "in_progress" });
    expect(mapper.tool(next as never).mcp).toBeUndefined();
    expect(mapper.tool(next as never).kind).toBe("execute");
  });
});
