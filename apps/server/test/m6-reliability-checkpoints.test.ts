import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineTool, ToolError } from "../src/mcp/define";
import { ToolRegistry } from "../src/mcp/registry";
import { parseAutomationMarkdown } from "../src/services/automations/templates";
import type { AppServices } from "../src/services/container";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

const caller = {
  role: "agent" as const,
  projectId: "p-1",
  sessionId: "s-1",
  caller: "mcp" as const,
  signal: new AbortController().signal,
};

describe("M6: tool reliability, outputSchema validation, timeouts, retries & telemetry", () => {
  it("validates structured outputSchema, enforces timeouts, retries transient failures, and records metrics", async () => {
    let flakyCalls = 0;
    let domainCalls = 0;
    const registry = new ToolRegistry(
      [
        defineTool({
          name: "typed_ok",
          description: "Returns a typed payload",
          roles: ["agent"],
          scope: "global",
          input: z.object({ value: z.number() }),
          outputSchema: z.object({ doubled: z.number() }),
          handler: async ({ value }) => ({ doubled: value * 2 }),
        }),
        defineTool({
          name: "typed_bad_output",
          description: "Violates output schema",
          roles: ["agent"],
          scope: "global",
          input: z.object({}),
          outputSchema: z.object({ requiredId: z.string() }),
          handler: async () => ({ wrongField: 123 }),
        }),
        defineTool({
          name: "slow_tool",
          description: "Exceeds timeout",
          roles: ["agent"],
          scope: "global",
          input: z.object({}),
          policy: { timeoutMs: 60 },
          handler: async () => {
            await new Promise((r) => setTimeout(r, 250));
            return { ok: true };
          },
        }),
        defineTool({
          name: "flaky_tool",
          description: "Succeeds on retry after transient error",
          roles: ["agent"],
          scope: "global",
          input: z.object({}),
          policy: { maxRetries: 2, backoffMs: 5 },
          handler: async () => {
            flakyCalls++;
            if (flakyCalls === 1) throw new Error("transient network glitch");
            return { recovered: true };
          },
        }),
        defineTool({
          name: "domain_error_tool",
          description: "Throws ToolError without retrying",
          roles: ["agent"],
          scope: "global",
          input: z.object({}),
          policy: { maxRetries: 2, backoffMs: 5 },
          handler: async () => {
            domainCalls++;
            throw new ToolError("bad user state");
          },
        }),
      ],
      { sessionRepo: { find: () => undefined } } as unknown as AppServices,
    );

    const listed = registry.list("agent");
    expect(listed.find((t) => t.name === "typed_ok")?.outputSchema).toMatchObject({
      type: "object",
      properties: { doubled: { type: "number" } },
    });

    const okRes = await registry.call("typed_ok", { value: 21 }, caller);
    expect(okRes.isError).toBe(false);
    expect(JSON.parse(okRes.text)).toEqual({ doubled: 42 });

    const badOut = await registry.call("typed_bad_output", {}, caller);
    expect(badOut.isError).toBe(true);
    expect(badOut.text).toContain("violating schema");

    const timedOut = await registry.call("slow_tool", {}, caller);
    expect(timedOut.isError).toBe(true);
    expect(timedOut.text).toContain("timed out after 60ms");

    const recovered = await registry.call("flaky_tool", {}, caller);
    expect(recovered.isError).toBe(false);
    expect(flakyCalls).toBe(2);

    const domainErr = await registry.call("domain_error_tool", {}, caller);
    expect(domainErr.isError).toBe(true);
    expect(domainCalls).toBe(1); // Domain ToolError is never retried

    // Names that aren't tools share one row: an agent can make up any number of them.
    for (const name of ["made_up_1", "made_up_2"]) {
      expect((await registry.call(name, {}, caller)).isError).toBe(true);
    }

    const snap = registry.toolMetrics.snapshot();
    expect(snap.totalCalls).toBe(7);
    expect(snap.failedCalls).toBe(5);
    expect(snap.tools.map((t) => t.tool).filter((t) => t.startsWith("made_up"))).toEqual([]);
    expect(snap.tools.find((t) => t.tool === "(unknown)")?.totalCalls).toBe(2);
    expect(snap.tools.find((t) => t.tool === "slow_tool")?.timeoutCalls).toBe(1);
    expect(snap.tools.find((t) => t.tool === "typed_bad_output")?.outputValidationFailures).toBe(1);
    expect(snap.tools.find((t) => t.tool === "flaky_tool")?.successCalls).toBe(1);
  });
});

describe("the hygiene sweep template", () => {
  it("is read-only and starts from the report", () => {
    const md = readFileSync(
      join(REPO_ROOT, "apps/server/templates/automations/hygiene-sweep.md"),
      "utf8",
    );
    const parsed = parseAutomationMarkdown(md, "hygiene-sweep");
    expect(parsed.workKey).toBe("automation:hygiene-sweep");
    expect(parsed.frontmatter.autonomy).toBe("read_only");
    expect(md).toContain("{{hygiene.report}}");
  });
});
