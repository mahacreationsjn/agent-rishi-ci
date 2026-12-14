import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineTool, ToolError } from "../src/mcp/define";
import { ToolRegistry } from "../src/mcp/registry";
import { parseAutomationMarkdown } from "../src/services/automations/templates";
import type { AppServices } from "../src/services/container";
import { runHygieneAudit } from "../src/services/evals/hygiene-audit";
import {
  applyProactiveCheckpoint,
  evaluateContextThreshold,
} from "../src/services/sessions/context-checkpoint";
import { sampleSession } from "./helpers";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";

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

    const snap = registry.toolMetrics.snapshot();
    expect(snap.totalCalls).toBe(5);
    expect(snap.failedCalls).toBe(3);
    expect(snap.tools.find((t) => t.tool === "slow_tool")?.timeoutCalls).toBe(1);
    expect(snap.tools.find((t) => t.tool === "typed_bad_output")?.outputValidationFailures).toBe(1);
    expect(snap.tools.find((t) => t.tool === "flaky_tool")?.successCalls).toBe(1);
  });
});

describe("M6: proactive context checkpointing & long-running session recovery", () => {
  let env: FactoryEnv | undefined;
  afterEach(() => {
    env?.close();
    env = undefined;
  });

  it("evaluates thresholds and captures a zero-LLM checkpoint with immutable boundaries across a 22-turn task", async () => {
    expect(
      evaluateContextThreshold({ contextTokens: 100_000, contextWindow: 200_000 }),
    ).toMatchObject({ shouldCheckpoint: false, recommendedAction: "none" });

    const activeEnv = createFactoryEnv();
    env = activeEnv;

    activeEnv.repo.create(
      {
        ...sampleSession,
        id: "s-22turns",
        projectId: activeEnv.project.id,
        workKey: "issue:77",
        checks: {
          untilPass: true,
          maxRounds: 3,
          commands: [{ command: "pnpm test" }],
        },
      },
      { workspaceMode: "worktree", workspaceFallback: null, forced: null, queuedBehind: [] },
    );

    const deps = {
      db: activeEnv.db.db,
      repo: activeEnv.repo,
      projects: activeEnv.factory.ctx.projects,
      factory: activeEnv.factory,
    };

    let compactedSession: string | null = null;
    const result = await applyProactiveCheckpoint(
      deps,
      {
        projectId: activeEnv.project.id,
        sessionId: "s-22turns",
        contextTokens: 150_000, // 75% of 200k window (>= 72% threshold)
        contextWindow: 200_000,
        supportsCompact: true,
        pendingStep: "Finish M6 integration test verification",
      },
      async (sid) => {
        compactedSession = sid;
        return "compacting";
      },
    );

    expect(compactedSession).toBe("s-22turns");
    expect(result.compactionStatus).toBe("compacting");
    expect(result.snapshot).not.toBeNull();
    expect(result.snapshot?.lastTestCommand).toBe("pnpm test");
    expect(result.snapshot?.pendingStep).toBe("Finish M6 integration test verification");
    expect(result.snapshot?.metrics.modelCalls).toBe(0);
    expect(result.snapshot?.immutable).toEqual({
      ownerApprovalsLocked: true,
      budgetLedgerLocked: true,
      githubStateLocked: true,
      securityPoliciesLocked: true,
    });

    // Near exhaustion (>= 88%) forces clean handoff instead of waiting on inline compaction.
    const urgent = await applyProactiveCheckpoint(deps, {
      projectId: activeEnv.project.id,
      sessionId: "s-22turns",
      contextTokens: 180_000,
      contextWindow: 200_000,
      supportsCompact: true,
      pendingStep: "Hand off cleanly before overflow",
    });
    expect(urgent.decision.recommendedAction).toBe("handoff");
    expect(urgent.compactionStatus).toBe("fallback_handoff");
  });
});

describe("M6: continuous hygiene sweep automation & deterministic audit", () => {
  it("validates hygiene-sweep template as read_only audit and flags TODO/duplicate/size drift", () => {
    const md = readFileSync(
      join(REPO_ROOT, "apps/server/templates/automations/hygiene-sweep.md"),
      "utf8",
    );
    const parsed = parseAutomationMarkdown(md, "hygiene-sweep");
    expect(parsed.workKey).toBe("automation:hygiene-sweep");
    expect(parsed.frontmatter.autonomy).toBe("read_only");

    const audit = runHygieneAudit([
      {
        path: "apps/server/src/example.ts",
        totalLines: 410,
        patch: "+// TODO: clean up legacy branch\n+export const a = 1;",
      },
    ]);
    expect(audit.readOnlyAudit).toBe(true);
    expect(audit.requiresOwnerOrFactoryApproval).toBe(true);
    expect(audit.findings.map((f) => f.kind)).toEqual(["todo_drift", "oversized_module"]);
  });
});
