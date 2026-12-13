import {
  type BatchCostEstimate,
  type BatchJobResultItem,
  BatchJobSubmission,
  type BatchProvider,
  type BatchRequestItem,
  type ModelPrice,
  OFFLINE_BATCH_DISCOUNT,
} from "@agent-rishi/contracts";
import { findPrice, priceTokens } from "../usage/prices";

/**
 * Pure codecs, validation, and 50%-discount cost estimation for offline batch requests
 * (Golden Task evals, bulk classification, issue triage).
 */

/** Validate an offline batch submission and guard against duplicate customIds. */
export function assertOfflineBatchSubmission(raw: unknown): BatchJobSubmission {
  const submission = BatchJobSubmission.parse(raw);
  const seen = new Set<string>();
  for (const item of submission.requests) {
    if (seen.has(item.customId)) {
      throw new Error(`Duplicate batch request customId: ${item.customId}`);
    }
    seen.add(item.customId);
  }
  return submission;
}

/**
 * Estimate standard vs 50%-discounted offline batch cost across `requests` using bundled/override
 * price tables (`claude` for Anthropic, `codex` for OpenAI).
 */
export function estimateBatchCost(
  provider: BatchProvider,
  requests: readonly BatchRequestItem[],
  overrides: ModelPrice[] = [],
): BatchCostEstimate {
  const pricingProvider = provider === "anthropic" ? "claude" : "codex";
  let standardCostUsd = 0;
  let pricedRequests = 0;
  let unpricedRequests = 0;

  for (const req of requests) {
    const inputTokens =
      req.estimatedInputTokens ??
      Math.ceil(((req.system?.length ?? 0) + req.userPrompt.length) / 4);
    const outputTokens = req.estimatedOutputTokens ?? Math.min(req.maxTokens, 512);
    const price = findPrice(pricingProvider, req.model, overrides);
    if (!price) {
      unpricedRequests++;
      continue;
    }
    pricedRequests++;
    standardCostUsd += priceTokens(
      {
        inputTokens,
        outputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      },
      price,
    );
  }

  const roundedStd = Math.round(standardCostUsd * 1_000_000) / 1_000_000;
  const batchCostUsd = Math.round(roundedStd * OFFLINE_BATCH_DISCOUNT * 1_000_000) / 1_000_000;
  const savingsUsd = Math.round((roundedStd - batchCostUsd) * 1_000_000) / 1_000_000;
  return {
    standardCostUsd: roundedStd,
    batchCostUsd,
    savingsUsd,
    pricedRequests,
    unpricedRequests,
  };
}

/** Format an Anthropic Message Batches API JSON request body. */
export function encodeAnthropicBatchBody(requests: readonly BatchRequestItem[]): {
  requests: Array<{
    custom_id: string;
    params: {
      model: string;
      max_tokens: number;
      system?: string;
      temperature?: number;
      messages: Array<{ role: "user"; content: string }>;
    };
  }>;
} {
  return {
    requests: requests.map((item) => ({
      custom_id: item.customId,
      params: {
        model: item.model,
        max_tokens: item.maxTokens,
        ...(item.system ? { system: item.system } : {}),
        ...(item.temperature !== undefined ? { temperature: item.temperature } : {}),
        messages: [{ role: "user", content: item.userPrompt }],
      },
    })),
  };
}

/** Format an OpenAI Batch API JSONL file payload (`/v1/chat/completions`). */
export function encodeOpenAiBatchJsonl(requests: readonly BatchRequestItem[]): string {
  return requests
    .map((item) => {
      const messages: Array<{ role: "system" | "user"; content: string }> = [];
      if (item.system) messages.push({ role: "system", content: item.system });
      messages.push({ role: "user", content: item.userPrompt });
      return JSON.stringify({
        custom_id: item.customId,
        method: "POST",
        url: "/v1/chat/completions",
        body: {
          model: item.model,
          max_tokens: item.maxTokens,
          ...(item.temperature !== undefined ? { temperature: item.temperature } : {}),
          messages,
        },
      });
    })
    .join("\n");
}

/** Parse Anthropic Message Batches JSONL output into normalized `BatchJobResultItem[]`. */
export function parseAnthropicBatchResultsJsonl(jsonl: string): BatchJobResultItem[] {
  const out: BatchJobResultItem[] = [];
  for (const line of jsonl.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const row = JSON.parse(trimmed) as {
      custom_id: string;
      result: {
        type: "succeeded" | "errored" | "canceled" | "expired";
        message?: {
          content?: Array<{ type: string; text?: string }>;
          usage?: {
            input_tokens?: number;
            output_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
          };
        };
        error?: { message?: string };
      };
    };
    const text =
      row.result.type === "succeeded"
        ? (row.result.message?.content
            ?.filter((c) => c.type === "text" && typeof c.text === "string")
            .map((c) => c.text)
            .join("") ?? "")
        : null;
    const u = row.result.message?.usage;
    out.push({
      customId: row.custom_id,
      status: row.result.type,
      text,
      ...(u
        ? {
            tokens: {
              inputTokens: u.input_tokens ?? 0,
              outputTokens: u.output_tokens ?? 0,
              cacheReadTokens: u.cache_read_input_tokens ?? 0,
              cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
            },
          }
        : {}),
      error:
        row.result.type === "succeeded" ? null : (row.result.error?.message ?? row.result.type),
    });
  }
  return out;
}

/** Parse OpenAI Batch output JSONL into normalized `BatchJobResultItem[]`. */
export function parseOpenAiBatchResultsJsonl(jsonl: string): BatchJobResultItem[] {
  const out: BatchJobResultItem[] = [];
  for (const line of jsonl.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const row = JSON.parse(trimmed) as {
      custom_id: string;
      response?: {
        status_code?: number;
        body?: {
          choices?: Array<{ message?: { content?: string | null } }>;
          usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            prompt_tokens_details?: { cached_tokens?: number };
          };
        };
      };
      error?: { message?: string } | null;
    };
    const ok =
      !row.error &&
      (row.response?.status_code ?? 0) >= 200 &&
      (row.response?.status_code ?? 0) < 300;
    const u = row.response?.body?.usage;
    const cached = u?.prompt_tokens_details?.cached_tokens ?? 0;
    const prompt = u?.prompt_tokens ?? 0;
    out.push({
      customId: row.custom_id,
      status: ok ? "succeeded" : "errored",
      text: ok ? (row.response?.body?.choices?.[0]?.message?.content ?? "") : null,
      ...(u
        ? {
            tokens: {
              inputTokens: Math.max(0, prompt - cached),
              outputTokens: u.completion_tokens ?? 0,
              cacheReadTokens: cached,
              cacheWriteTokens: 0,
            },
          }
        : {}),
      error: ok ? null : (row.error?.message ?? `HTTP ${row.response?.status_code ?? "error"}`),
    });
  }
  return out;
}
