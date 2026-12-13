import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  assertOfflineBatchSubmission,
  encodeAnthropicBatchBody,
  encodeOpenAiBatchJsonl,
  estimateBatchCost,
  getBatchStatus,
  parseAnthropicBatchResultsJsonl,
  parseOpenAiBatchResultsJsonl,
  submitAnthropicBatch,
  submitOpenAiBatch,
} from "../src/services/evals/batch-adapter";
import {
  evaluateGoldenSuite,
  filterGoldenTasks,
  loadGoldenDataset,
  runGoldenTaskChecks,
} from "../src/services/evals/golden-runner";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

describe("M5: golden task dataset & eval runner", () => {
  it("loads the curated 12-task dataset spanning all categories and verifies deterministic file/symbol checks", async () => {
    const dataset = loadGoldenDataset();
    expect(dataset.tasks.length).toBeGreaterThanOrEqual(12);

    const categories = new Set(dataset.tasks.map((t) => t.category));
    expect(categories).toEqual(
      new Set(["bugfix", "feature", "refactor", "cross_platform", "security", "test_writing"]),
    );

    const securityTasks = filterGoldenTasks(dataset, { categories: ["security"] });
    expect(securityTasks.length).toBeGreaterThanOrEqual(2);

    for (const task of dataset.tasks) {
      const staticOnly = {
        ...task,
        gradingChecks: task.gradingChecks.filter(
          (c) => c.kind === "file_exists" || c.kind === "symbol_check",
        ),
      };
      const outcomes = await runGoldenTaskChecks(staticOnly, REPO_ROOT);
      expect(outcomes.length).toBeGreaterThan(0);
      for (const outcome of outcomes) {
        expect(outcome.passed, `${task.id} -> ${outcome.checkId}: ${outcome.detail}`).toBe(true);
      }
    }
  });

  it("measures pass rate, slop findings, cache hit ratio, and cost per success deltas for candidate variants", async () => {
    const dataset = loadGoldenDataset();
    const subset = filterGoldenTasks(dataset, {
      taskIds: ["gt-03-f11-usage-settings-typecheck", "gt-12-cross-platform-adversarial-symlink"],
    });
    expect(subset).toHaveLength(2);

    const improved = await evaluateGoldenSuite({
      tasks: subset,
      variant: "cached-prompt-v2",
      repoRoot: REPO_ROOT,
      runCommandCheck: () => ({ passed: true, detail: "vitest ok" }),
      executeTask: (task, checks) => ({
        passed: checks.every((c) => c.passed),
        reviseRounds: 0,
        tokens: {
          inputTokens: Math.round(task.baseline.tokens.inputTokens * 0.6),
          outputTokens: task.baseline.tokens.outputTokens,
          cacheReadTokens: task.baseline.tokens.cacheReadTokens + 3000,
          cacheWriteTokens: 0,
        },
        costUsd: Math.round(task.baseline.costUsd * 0.7 * 1e6) / 1e6,
        durationMs: 12_000,
        patches: [{ path: "apps/server/src/clean.ts", patch: "+export const ok = true;\n" }],
      }),
    });

    expect(improved.metrics.passedTasks).toBe(2);
    expect(improved.metrics.avgSlopFindings).toBe(0);
    expect(improved.comparison.gatePassed).toBe(true);
    expect(improved.comparison.costPerSuccessDeltaUsd).toBeLessThan(0);
    expect(improved.comparison.cacheHitDelta).toBeGreaterThan(0);

    const sloppy = await evaluateGoldenSuite({
      tasks: [subset[0] as NonNullable<(typeof subset)[number]>],
      variant: "sloppy-regression",
      repoRoot: REPO_ROOT,
      runCommandCheck: () => ({ passed: false, detail: "failed" }),
      executeTask: () => ({
        passed: false,
        reviseRounds: 2,
        tokens: {
          inputTokens: 20_000,
          outputTokens: 2_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        costUsd: 0.2,
        durationMs: 25_000,
        patches: [
          {
            path: "apps/server/src/slop.ts",
            patch: "+// TODO: quick hack left behind\n+export const bad = 1;",
          },
        ],
      }),
    });
    expect(sloppy.runs[0]?.slopFindings).toBe(1);
    expect(sloppy.comparison.gatePassed).toBe(false);
    expect(sloppy.metrics.costPerSuccessfulTaskUsd).toBeNull();
  });
});

describe("M5: offline-only batch API adapter (Anthropic + OpenAI)", () => {
  it("rejects duplicate customIds and non-offline purposes while estimating 50% batch discount", () => {
    expect(() =>
      assertOfflineBatchSubmission({
        provider: "anthropic",
        purpose: "golden_eval",
        requests: [
          { customId: "dup", model: "claude-sonnet-4-5", userPrompt: "hi" },
          { customId: "dup", model: "claude-sonnet-4-5", userPrompt: "there" },
        ],
      }),
    ).toThrow(/Duplicate batch request customId/);

    expect(() =>
      assertOfflineBatchSubmission({
        provider: "openai",
        purpose: "live_coding",
        requests: [{ customId: "a", model: "gpt-5.4-mini", userPrompt: "hi" }],
      }),
    ).toThrow();

    const est = estimateBatchCost("anthropic", [
      {
        customId: "a",
        model: "claude-sonnet-4-5",
        userPrompt: "Classify bug report",
        maxTokens: 512,
        estimatedInputTokens: 1_000_000,
        estimatedOutputTokens: 100_000,
      },
      {
        customId: "b",
        model: "unknown-offline-model",
        userPrompt: "Unknown pricing test",
        maxTokens: 256,
        estimatedInputTokens: 1000,
        estimatedOutputTokens: 100,
      },
    ]);
    // 1M * $3 + 0.1M * $15 = $4.50 standard -> $2.25 batch (50% discount)
    expect(est.standardCostUsd).toBe(4.5);
    expect(est.batchCostUsd).toBe(2.25);
    expect(est.savingsUsd).toBe(2.25);
    expect(est.pricedRequests).toBe(1);
    expect(est.unpricedRequests).toBe(1);
  });

  it("encodes and submits Anthropic Message Batches securely without leaking secrets", async () => {
    const reqs = [
      {
        customId: "gt-01",
        model: "claude-sonnet-4-5",
        system: "Grade code patch.",
        userPrompt: "Return JSON verdict.",
        maxTokens: 512,
      },
    ];
    const encoded = encodeAnthropicBatchBody(reqs);
    expect(encoded.requests[0]).toMatchObject({
      custom_id: "gt-01",
      params: { model: "claude-sonnet-4-5", max_tokens: 512, system: "Grade code patch." },
    });

    const seenHeaders: Record<string, string> = {};
    const status = await submitAnthropicBatch(
      { provider: "anthropic", purpose: "golden_eval", requests: reqs },
      {
        apiKey: "sk-ant-super-secret",
        baseUrl: "https://api.anthropic.com",
        fetch: async (_url, init) => {
          Object.assign(seenHeaders, init?.headers as Record<string, string>);
          return new Response(
            JSON.stringify({
              id: "msgbatch_123",
              processing_status: "in_progress",
              request_counts: { processing: 1, succeeded: 0, errored: 0, canceled: 0 },
              results_url: null,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    );
    expect(seenHeaders["x-api-key"]).toBe("sk-ant-super-secret");
    expect(seenHeaders["anthropic-version"]).toBe("2023-06-01");
    expect(status).toMatchObject({
      batchId: "msgbatch_123",
      provider: "anthropic",
      purpose: "golden_eval",
      state: "in_progress",
      totalRequests: 1,
    });

    const polled = await getBatchStatus("anthropic", "msgbatch_123", "golden_eval", {
      apiKey: "sk-ant-super-secret",
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: "msgbatch_123",
            processing_status: "ended",
            request_counts: { processing: 0, succeeded: 1, errored: 0, canceled: 0 },
            results_url: "https://api.anthropic.com/v1/messages/batches/msgbatch_123/results",
          }),
          { status: 200 },
        ),
    });
    expect(polled.state).toBe("completed");
    expect(polled.completedRequests).toBe(1);

    await expect(
      submitAnthropicBatch(
        { provider: "anthropic", purpose: "golden_eval", requests: reqs },
        {
          apiKey: "sk-ant-super-secret",
          fetch: async () => new Response(null, { status: 302 }),
        },
      ),
    ).rejects.toThrow(/doesn't follow it with a key/);

    const parsed = parseAnthropicBatchResultsJsonl(
      [
        JSON.stringify({
          custom_id: "gt-01",
          result: {
            type: "succeeded",
            message: {
              content: [{ type: "text", text: '{"pass":true}' }],
              usage: { input_tokens: 120, output_tokens: 20, cache_read_input_tokens: 400 },
            },
          },
        }),
        JSON.stringify({
          custom_id: "gt-02",
          result: { type: "errored", error: { message: "rate_limit" } },
        }),
      ].join("\n"),
    );
    expect(parsed).toEqual([
      {
        customId: "gt-01",
        status: "succeeded",
        text: '{"pass":true}',
        tokens: { inputTokens: 120, outputTokens: 20, cacheReadTokens: 400, cacheWriteTokens: 0 },
        error: null,
      },
      { customId: "gt-02", status: "errored", text: null, error: "rate_limit" },
    ]);
  });

  it("encodes, uploads, submits, and parses OpenAI offline Batch API jobs", async () => {
    const reqs = [
      {
        customId: "triage-1",
        model: "gpt-5.4-mini",
        system: "Classify issue",
        userPrompt: "Crash on startup",
        maxTokens: 256,
      },
    ];
    const jsonl = encodeOpenAiBatchJsonl(reqs);
    expect(JSON.parse(jsonl)).toMatchObject({
      custom_id: "triage-1",
      method: "POST",
      url: "/v1/chat/completions",
    });

    const calls: string[] = [];
    const status = await submitOpenAiBatch(
      { provider: "openai", purpose: "issue_triage", requests: reqs },
      {
        apiKey: "sk-openai-secret",
        fetch: async (input) => {
          const url = String(input);
          calls.push(url);
          if (url.endsWith("/v1/files")) {
            return new Response(JSON.stringify({ id: "file-abc" }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              id: "batch_456",
              status: "completed",
              request_counts: { total: 1, completed: 1, failed: 0 },
              output_file_id: "file-out-789",
            }),
            { status: 200 },
          );
        },
      },
    );
    expect(calls).toEqual(["https://api.openai.com/v1/files", "https://api.openai.com/v1/batches"]);
    expect(status).toMatchObject({
      batchId: "batch_456",
      provider: "openai",
      purpose: "issue_triage",
      state: "completed",
      completedRequests: 1,
      resultsUrl: "/v1/files/file-out-789/content",
    });

    const results = parseOpenAiBatchResultsJsonl(
      JSON.stringify({
        custom_id: "triage-1",
        response: {
          status_code: 200,
          body: {
            choices: [{ message: { content: "bug" } }],
            usage: {
              prompt_tokens: 300,
              completion_tokens: 15,
              prompt_tokens_details: { cached_tokens: 100 },
            },
          },
        },
        error: null,
      }),
    );
    expect(results).toEqual([
      {
        customId: "triage-1",
        status: "succeeded",
        text: "bug",
        tokens: { inputTokens: 200, outputTokens: 15, cacheReadTokens: 100, cacheWriteTokens: 0 },
        error: null,
      },
    ]);
  });
});
