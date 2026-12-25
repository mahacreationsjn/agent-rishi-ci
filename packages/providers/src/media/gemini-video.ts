import { createHash } from "node:crypto";
import {
  MAX_VIDEO_BYTES,
  VideoCredentialUnavailable,
  type VideoEngine,
  type VideoOptions,
  type VideoProviderStatus,
  type VideoSubmission,
  type VideoSubmitRequest,
} from "./video";

const BASE = "https://generativelanguage.googleapis.com";
const API = `${BASE}/v1beta`;
const ID = /^[a-zA-Z0-9_-]{1,200}$/;
const MAX_JSON_BYTES = Math.ceil(MAX_VIDEO_BYTES / 3) * 4 + 1024 * 1024;
const VIDEO_TOKENS_PER_SECOND = 5792;

interface GeminiVideo {
  type?: string;
  mime_type?: string;
  uri?: string;
  data?: string;
}

interface GeminiInteraction {
  id?: string;
  status?: string;
  steps?: { type?: string; content?: GeminiVideo[] }[];
  usage?: { total_output_tokens?: number; total_input_tokens?: number };
}

function output(interaction: GeminiInteraction): GeminiVideo | undefined {
  return interaction.steps
    ?.filter((step) => step.type === "model_output")
    .flatMap((step) => step.content ?? [])
    .find((part) => part.type === "video" && part.mime_type === "video/mp4");
}

function fileId(uri?: string): string | undefined {
  if (!uri) return undefined;
  try {
    const url = uri.startsWith("files/") ? new URL(`/v1beta/${uri}`, BASE) : new URL(uri);
    if (url.origin !== BASE || url.username || url.password) return undefined;
    return /^\/v1beta\/files\/([a-zA-Z0-9_-]{1,200})(?::download)?$/.exec(url.pathname)?.[1];
  } catch {
    return undefined;
  }
}

function safeDownloadUrl(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.port &&
    (url.origin === BASE ||
      url.hostname === "storage.googleapis.com" ||
      url.hostname.endsWith(".googleusercontent.com"))
  );
}

async function readBounded(response: Response, limit: number): Promise<Buffer> {
  const size = Number(response.headers.get("content-length"));
  if (!response.body) throw new Error("Gemini returned an empty response.");
  const reader = response.body.getReader();
  try {
    if (size > limit) throw new Error("The Gemini response exceeds the video size limit.");
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, total);
      total += value.byteLength;
      if (total > limit) throw new Error("The Gemini response exceeds the video size limit.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function checkResponse(response: Response): void {
  if (response.status === 401 || response.status === 403) throw new VideoCredentialUnavailable();
  if (!response.ok) throw new Error(`Gemini video returned HTTP ${response.status}.`);
}

const fingerprint = (key: string) => createHash("sha256").update(key).digest("hex");

/** Gemini Omni's Interactions API and Files API. No network is used during detection. */
export class GeminiVideoEngine implements VideoEngine {
  readonly kind = "video";
  readonly id = "gemini";
  readonly label = "Gemini video";
  readonly defaultModel = "gemini-omni-1.2-flash";
  readonly capabilities = { requiresApiKey: true };

  constructor(
    private readonly readKey: () => Promise<string | null>,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async detect() {
    const key = (await this.readKey())?.trim();
    return key
      ? { available: true as const, credentialId: fingerprint(key) }
      : { available: false as const, reason: "Add a Gemini API key in Video generation settings." };
  }

  supports() {
    return true; // Omni supports the full shared request range.
  }

  estimateOutputTokens(options: VideoOptions): number {
    return options.durationSeconds * VIDEO_TOKENS_PER_SECOND;
  }

  async generate(request: VideoSubmitRequest): Promise<VideoSubmission> {
    const key = await this.key(request.credentialId);
    request.beforeSubmit();
    const response = await this.fetchImpl(`${API}/interactions`, {
      method: "POST",
      headers: { "x-goog-api-key": key, "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(240_000)]),
      body: JSON.stringify({
        model: this.defaultModel,
        input: request.prompt,
        store: true,
        response_format: {
          type: "video",
          delivery: "uri",
          resolution: "720p",
          aspect_ratio: request.aspectRatio,
          duration: `${request.durationSeconds}s`,
        },
      }),
    });
    if ([400, 401, 402, 403, 404, 422, 429].includes(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      return {
        state: "refused",
        reason: `Gemini refused the video request (HTTP ${response.status}).`,
        retryable: ![400, 422].includes(response.status),
      };
    }
    checkResponse(response);
    const interaction = JSON.parse(
      (await readBounded(response, MAX_JSON_BYTES)).toString("utf8"),
    ) as GeminiInteraction;
    if (!interaction.id || !ID.test(interaction.id)) {
      throw new Error("Gemini did not return a recoverable interaction ID.");
    }
    const id = fileId(output(interaction)?.uri);
    return { state: "accepted", reference: id ? `${interaction.id}/${id}` : interaction.id };
  }

  async status(
    reference: string,
    credentialId: string,
    signal: AbortSignal,
  ): Promise<VideoProviderStatus> {
    const [interactionId, previousFileId, extra] = reference.split("/");
    if (
      !interactionId ||
      !ID.test(interactionId) ||
      extra !== undefined ||
      (previousFileId !== undefined && !ID.test(previousFileId))
    ) {
      throw new Error("The Gemini interaction reference is invalid.");
    }
    const key = await this.key(credentialId);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
    if (previousFileId) return this.file(previousFileId, key, deadline);
    const interaction = await this.apiJson<GeminiInteraction>(
      `interactions/${interactionId}`,
      key,
      deadline,
      MAX_JSON_BYTES,
    );
    const tokens = interaction.usage?.total_output_tokens;
    const used = tokens ? { outputTokens: tokens } : {};
    if (interaction.status === "cancelled" || interaction.status === "canceled") {
      return { state: "cancelled", reason: "Gemini cancelled the job.", ...used };
    }
    if (interaction.status === "failed" || interaction.status === "incomplete") {
      return { state: "failed", reason: "Gemini could not generate the video.", ...used };
    }
    if (interaction.status !== "completed") return { state: "running" };
    const video = output(interaction);
    if (video?.data) {
      if (video.data.length > Math.ceil(MAX_VIDEO_BYTES / 3) * 4) {
        const reason = "Gemini's video exceeds the size limit.";
        return { state: "failed", reason, produced: true, ...used };
      }
      const bytes = Buffer.from(video.data, "base64");
      return { state: "ready", bytes, ...used };
    }
    const id = fileId(video?.uri);
    if (!id) {
      const reason = "Gemini completed without an MP4 result.";
      return { state: "failed", reason, produced: true, ...used };
    }
    const file = await this.file(id, key, deadline);
    return file.state === "running" ? file : { ...file, ...used };
  }

  private async key(credentialId: string): Promise<string> {
    const key = (await this.readKey())?.trim();
    if (!key || credentialId !== fingerprint(key)) throw new VideoCredentialUnavailable();
    return key;
  }

  private async apiJson<T>(path: string, key: string, signal: AbortSignal, limit = 256_000) {
    const response = await this.fetchImpl(`${API}/${path}`, {
      headers: { "x-goog-api-key": key },
      redirect: "error",
      signal,
    });
    checkResponse(response);
    return JSON.parse((await readBounded(response, limit)).toString("utf8")) as T;
  }

  private async file(id: string, key: string, signal: AbortSignal): Promise<VideoProviderStatus> {
    const metadata = await this.apiJson<{ state?: string }>(`files/${id}`, key, signal);
    if (metadata.state === "FAILED") {
      return {
        state: "failed",
        reason: "Gemini could not prepare the video file.",
        produced: true,
      };
    }
    if (metadata.state !== "ACTIVE") return { state: "running" };
    let url = new URL(`${API}/files/${id}:download?alt=media`);
    for (let hops = 0; hops < 4; hops++) {
      const response = await this.fetchImpl(url, {
        headers: url.origin === BASE ? { "x-goog-api-key": key } : {},
        redirect: "manual",
        signal,
      });
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel().catch(() => undefined);
        url = new URL(location, url);
        if (!safeDownloadUrl(url)) throw new Error("Gemini returned an untrusted video location.");
        continue;
      }
      checkResponse(response);
      if (
        response.headers.get("content-type")?.split(";")[0] !== "video/mp4" &&
        response.headers.get("content-type")?.split(";")[0] !== "application/octet-stream"
      ) {
        await response.body?.cancel().catch(() => undefined);
        return { state: "failed", reason: "Gemini did not return an MP4 video.", produced: true };
      }
      return { state: "ready", bytes: await readBounded(response, MAX_VIDEO_BYTES) };
    }
    throw new Error("Gemini's video download redirected too many times.");
  }
}
