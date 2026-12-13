import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineTool } from "../src/mcp/define";
import {
  collapseDuplicateLines,
  MAX_TOOL_OUTPUT_CHARS,
  sanitizeToolOutput,
} from "../src/mcp/output-hygiene";
import { ToolRegistry } from "../src/mcp/registry";

describe("MCP tool output hygiene", () => {
  it("preserves valid JSON below the cap verbatim", () => {
    const payload = JSON.stringify({
      ok: true,
      lines: Array.from({ length: 12 }, () => "same-line"),
    });
    expect(payload.length).toBeLessThan(MAX_TOOL_OUTPUT_CHARS);
    expect(sanitizeToolOutput(payload)).toBe(payload);
  });

  it("collapses long runs of consecutive duplicate lines", () => {
    const noisy = ["start", ...Array.from({ length: 15 }, () => "polling..."), "done"].join("\n");
    const collapsed = collapseDuplicateLines(noisy, 4);
    expect(collapsed).toContain("[... repeated line omitted 14 more times]");
    expect(sanitizeToolOutput(noisy)).toContain("[... repeated line omitted 14 more times]");
  });

  it("keeps head, middle error lines, and tail within maxChars for huge outputs", () => {
    const cap = 800;
    const filler = Array.from({ length: 60 }, (_, i) => `info line ${i}: all good`).join("\n");
    const huge = [
      "HEADER: command started",
      filler,
      "FATAL ERROR: Cannot read properties of undefined",
      filler,
      "TAIL SUMMARY: 1 failed, 99 passed",
    ].join("\n");

    const sanitized = sanitizeToolOutput(huge, cap);
    expect(sanitized.length).toBeLessThanOrEqual(cap);
    expect(sanitized).toContain("HEADER: command started");
    expect(sanitized).toContain("FATAL ERROR: Cannot read properties of undefined");
    expect(sanitized).toContain("TAIL SUMMARY: 1 failed, 99 passed");
    expect(sanitized).toContain("truncated");
  });

  it("sanitizes oversized plain-text tool outputs through ToolRegistry.call()", async () => {
    const bigTool = defineTool({
      name: "test_big_log",
      description: "Emit a large noisy log",
      roles: ["agent"],
      scope: "session",
      alwaysLoad: true,
      input: z.object({ mode: z.enum(["log", "json"]) }),
      handler: async ({ mode }) => {
        if (mode === "json") {
          return { ok: true, count: 42 };
        }
        return [
          "START",
          ...Array.from({ length: 600 }, (_, i) => `verbose trace ${i} ${"x".repeat(40)}`),
          "ERROR: build failed on target",
          "END SUMMARY",
        ].join("\n");
      },
    });
    const registry = new ToolRegistry([bigTool as never], {
      sessionRepo: { find: () => undefined },
    } as never);
    const caller = {
      role: "agent" as const,
      caller: "mcp" as const,
      signal: new AbortController().signal,
      projectId: "p1",
      sessionId: "s1",
    };

    const jsonRes = await registry.call("test_big_log", { mode: "json" }, caller);
    expect(jsonRes.isError).toBe(false);
    expect(JSON.parse(jsonRes.text)).toEqual({ ok: true, count: 42 });

    const logRes = await registry.call("test_big_log", { mode: "log" }, caller);
    expect(logRes.isError).toBe(false);
    expect(logRes.text.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_CHARS);
    expect(logRes.text).toContain("START");
    expect(logRes.text).toContain("ERROR: build failed on target");
    expect(logRes.text).toContain("END SUMMARY");
  });
});
