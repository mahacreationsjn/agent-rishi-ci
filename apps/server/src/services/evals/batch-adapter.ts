import {
  type BatchJobState,
  BatchJobStatus,
  type BatchJobSubmission,
  type BatchProvider,
} from "@agent-rishi/contracts";
import {
  endpoint,
  headerSafe,
  hostLabel,
  ProviderRequestError,
  providerRequest,
} from "../connections/provider-http";
import {
  assertOfflineBatchSubmission,
  encodeAnthropicBatchBody,
  encodeOpenAiBatchJsonl,
  estimateBatchCost,
  parseAnthropicBatchResultsJsonl,
  parseOpenAiBatchResultsJsonl,
} from "./batch-codecs";

export {
  assertOfflineBatchSubmission,
  encodeAnthropicBatchBody,
  encodeOpenAiBatchJsonl,
  estimateBatchCost,
  parseAnthropicBatchResultsJsonl,
  parseOpenAiBatchResultsJsonl,
};

/**
 * Offline-only Batch API HTTP transport (Phase M5) for Golden Task evaluation, bulk issue triage,
 * and classification. Refuses synchronous coding loops and preserves API key redaction through
 * `providerRequest`.
 */

const ANTHROPIC_DEFAULT_BASE = "https://api.anthropic.com";
const OPENAI_DEFAULT_BASE = "https://api.openai.com";
const DEFAULT_TIMEOUT_MS = 30_000;

export interface BatchTransportOptions {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  stillAllowed?: () => boolean;
}

type AnthropicBatchApiRow = {
  id: string;
  processing_status: string;
  request_counts?: { processing?: number; succeeded?: number; errored?: number; canceled?: number };
  results_url?: string | null;
  created_at?: string;
};

type OpenAiBatchApiRow = {
  id: string;
  status: string;
  request_counts?: { total?: number; completed?: number; failed?: number };
  output_file_id?: string | null;
};

function mapAnthropicState(status: string): BatchJobState {
  if (status === "ended") return "completed";
  if (status === "canceling") return "canceled";
  return "in_progress";
}

function mapOpenAiState(status: string): BatchJobState {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
    case "expired":
      return "failed";
    case "cancelling":
    case "cancelled":
      return "canceled";
    default:
      return "in_progress";
  }
}

function requireValidKey(apiKey: string): void {
  if (!apiKey || !headerSafe(apiKey)) {
    throw new ProviderRequestError("not_allowed", "Invalid API key header value for batch request");
  }
}

function parseJsonAnswer<T>(answer: { status: number; text: string | null }, host: string): T {
  if (answer.text === null) {
    throw new ProviderRequestError(
      answer.status === 401 || answer.status === 403 ? "not_allowed" : "unreachable",
      `${host} rejected offline batch request (HTTP ${answer.status})`,
    );
  }
  return JSON.parse(answer.text) as T;
}

function toAnthropicBatchStatus(
  data: AnthropicBatchApiRow,
  purpose: BatchJobSubmission["purpose"],
  fallbackTotal?: number,
): BatchJobStatus {
  const counts = data.request_counts ?? {};
  const completedRequests = counts.succeeded ?? 0;
  const failedRequests = (counts.errored ?? 0) + (counts.canceled ?? 0);
  const totalFromCounts = (counts.processing ?? 0) + completedRequests + failedRequests;
  return BatchJobStatus.parse({
    batchId: data.id,
    provider: "anthropic",
    purpose,
    state: mapAnthropicState(data.processing_status),
    totalRequests: fallbackTotal ?? totalFromCounts,
    completedRequests,
    failedRequests,
    resultsUrl: data.results_url ?? null,
    createdAt: data.created_at,
  });
}

function toOpenAiBatchStatus(
  data: OpenAiBatchApiRow,
  purpose: BatchJobSubmission["purpose"],
  fallbackTotal = 0,
): BatchJobStatus {
  return BatchJobStatus.parse({
    batchId: data.id,
    provider: "openai",
    purpose,
    state: mapOpenAiState(data.status),
    totalRequests: data.request_counts?.total ?? fallbackTotal,
    completedRequests: data.request_counts?.completed ?? 0,
    failedRequests: data.request_counts?.failed ?? 0,
    resultsUrl: data.output_file_id ? `/v1/files/${data.output_file_id}/content` : null,
  });
}

/** Submit an Anthropic Message Batch (`POST /v1/messages/batches`). */
export async function submitAnthropicBatch(
  submission: BatchJobSubmission,
  opts: BatchTransportOptions,
): Promise<BatchJobStatus> {
  if (submission.provider !== "anthropic") {
    throw new Error(`Expected anthropic provider, got ${submission.provider}`);
  }
  assertOfflineBatchSubmission(submission);
  requireValidKey(opts.apiKey);
  const url = endpoint(opts.baseUrl ?? ANTHROPIC_DEFAULT_BASE, "/v1/messages/batches");
  const answer = await providerRequest({
    url,
    method: "POST",
    headers: { "x-api-key": opts.apiKey, "anthropic-version": "2023-06-01" },
    body: encodeAnthropicBatchBody(submission.requests),
    key: opts.apiKey,
    fetch: opts.fetch,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    stillAllowed: opts.stillAllowed,
  });
  const data = parseJsonAnswer<AnthropicBatchApiRow>(answer, hostLabel(url, opts.apiKey));
  return toAnthropicBatchStatus(data, submission.purpose, submission.requests.length);
}

/** Upload an OpenAI batch JSONL file (`/v1/files`) and create `/v1/batches`. */
export async function submitOpenAiBatch(
  submission: BatchJobSubmission,
  opts: BatchTransportOptions,
): Promise<BatchJobStatus> {
  if (submission.provider !== "openai") {
    throw new Error(`Expected openai provider, got ${submission.provider}`);
  }
  assertOfflineBatchSubmission(submission);
  requireValidKey(opts.apiKey);
  const base = opts.baseUrl ?? OPENAI_DEFAULT_BASE;
  const filesUrl = endpoint(base, "/v1/files");
  const host = hostLabel(filesUrl, opts.apiKey);
  if (opts.stillAllowed && !opts.stillAllowed()) {
    throw new ProviderRequestError("not_allowed", "API key grant stopped before batch upload");
  }
  const form = new FormData();
  form.append("purpose", "batch");
  form.append(
    "file",
    new Blob([encodeOpenAiBatchJsonl(submission.requests)], { type: "application/jsonl" }),
    `${submission.purpose}.jsonl`,
  );
  const fileRes = await (opts.fetch ?? fetch)(filesUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${opts.apiKey}` },
    body: form,
    redirect: "manual",
    signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });
  if (!fileRes.ok) {
    await fileRes.body?.cancel().catch(() => {});
    throw new ProviderRequestError(
      fileRes.status === 401 || fileRes.status === 403 ? "not_allowed" : "unreachable",
      `${host} rejected offline batch file upload (HTTP ${fileRes.status})`,
    );
  }
  const uploaded = (await fileRes.json()) as { id: string };

  const batchUrl = endpoint(base, "/v1/batches");
  const answer = await providerRequest({
    url: batchUrl,
    method: "POST",
    headers: { authorization: `Bearer ${opts.apiKey}` },
    body: {
      input_file_id: uploaded.id,
      endpoint: "/v1/chat/completions",
      completion_window: "24h",
      metadata: { purpose: submission.purpose },
    },
    key: opts.apiKey,
    fetch: opts.fetch,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    stillAllowed: opts.stillAllowed,
  });
  const data = parseJsonAnswer<OpenAiBatchApiRow>(answer, hostLabel(batchUrl, opts.apiKey));
  return toOpenAiBatchStatus(data, submission.purpose, submission.requests.length);
}

/** Poll status of an existing offline Anthropic or OpenAI batch job. */
export async function getBatchStatus(
  provider: BatchProvider,
  batchId: string,
  purpose: BatchJobSubmission["purpose"],
  opts: BatchTransportOptions,
): Promise<BatchJobStatus> {
  requireValidKey(opts.apiKey);
  if (provider === "anthropic") {
    const url = endpoint(
      opts.baseUrl ?? ANTHROPIC_DEFAULT_BASE,
      `/v1/messages/batches/${encodeURIComponent(batchId)}`,
    );
    const answer = await providerRequest({
      url,
      method: "GET",
      headers: { "x-api-key": opts.apiKey, "anthropic-version": "2023-06-01" },
      key: opts.apiKey,
      fetch: opts.fetch,
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      stillAllowed: opts.stillAllowed,
    });
    return toAnthropicBatchStatus(
      parseJsonAnswer<AnthropicBatchApiRow>(answer, hostLabel(url, opts.apiKey)),
      purpose,
    );
  }

  const url = endpoint(
    opts.baseUrl ?? OPENAI_DEFAULT_BASE,
    `/v1/batches/${encodeURIComponent(batchId)}`,
  );
  const answer = await providerRequest({
    url,
    method: "GET",
    headers: { authorization: `Bearer ${opts.apiKey}` },
    key: opts.apiKey,
    fetch: opts.fetch,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    stillAllowed: opts.stillAllowed,
  });
  return toOpenAiBatchStatus(
    parseJsonAnswer<OpenAiBatchApiRow>(answer, hostLabel(url, opts.apiKey)),
    purpose,
  );
}
