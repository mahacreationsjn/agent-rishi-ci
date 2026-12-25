import type { GenerateVideoRequest } from "@agent-rishi/contracts";
import type { MediaEngine, MediaEngineAvailability } from "./engines";

export type VideoOptions = Omit<GenerateVideoRequest, "requestKey">;

export interface VideoSubmitRequest extends VideoOptions {
  requestKey: string;
  credentialId: string;
  signal: AbortSignal;
  /** Call synchronously immediately before the outbound submission, after credential reads. */
  beforeSubmit(): void;
}

/** Keep provider references internal. Only a definite refusal permits trying another engine. */
export type VideoSubmission =
  | { state: "accepted"; reference: string }
  | { state: "refused"; reason: string; retryable: boolean };

/** What a job used, as far as the provider says. */
export interface VideoUsage {
  costUsd?: number;
  outputTokens?: number;
  /** A video was made, though it can't be used: without figures, it counts as estimated. */
  produced?: boolean;
}

export type VideoProviderStatus =
  | { state: "running" }
  | ({ state: "failed" | "cancelled"; reason: string } & VideoUsage)
  | ({ state: "ready"; bytes: Buffer } & VideoUsage);

export type VideoAvailability =
  | { available: true; credentialId: string }
  | (MediaEngineAvailability & { available: false });

/** A provider adapter returns a recoverable reference, then polls and downloads by that reference. */
export interface VideoEngine extends MediaEngine<"video", VideoSubmitRequest, VideoSubmission> {
  detect(): Promise<VideoAvailability>;
  supports(options: VideoOptions): boolean;
  status(
    reference: string,
    credentialId: string,
    signal: AbortSignal,
  ): Promise<VideoProviderStatus>;
  reconcile?(request: Omit<VideoSubmitRequest, "beforeSubmit">): Promise<VideoSubmission | null>;
  cancel?(reference: string, credentialId: string, signal: AbortSignal): Promise<void>;
  estimateOutputTokens?(options: VideoOptions): number;
}

/** The provider call cannot run with a different credential from the one bound at dispatch. */
export class VideoCredentialUnavailable extends Error {
  constructor() {
    super("Reconnect the original video account to continue this job.");
    this.name = "VideoCredentialUnavailable";
  }
}

export const MAX_VIDEO_BYTES = 20 * 1024 * 1024;
