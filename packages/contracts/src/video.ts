import { z } from "zod";
import { Id, Timestamp } from "./common";
import { BudgetHold } from "./usage";

/** Stable media registry key for a configured video connection. */
export const VideoConnectionId = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const Order = z
  .array(VideoConnectionId)
  .max(20)
  .refine((ids) => new Set(ids).size === ids.length, "Each video connection can appear once");

/** Video dispatch is off by default. Pinned routing uses the first entry only. */
export const VideoRouting = z.object({
  mode: z.enum(["off", "auto", "pinned"]).default("off"),
  connections: Order.default(["gemini"]),
});
export type VideoRouting = z.infer<typeof VideoRouting>;

export const VideoSettings = VideoRouting.extend({
  projects: z.record(z.string(), VideoRouting).default({}),
});

export const VideoAspectRatio = z.enum(["16:9", "9:16"]);
export const VideoDuration = z.int().min(3).max(15);

/** Agent Rishi's provider-independent text-to-video request. Keep the key for retries. */
export const GenerateVideoRequest = z.strictObject({
  requestKey: z.string().trim().min(1).max(120).describe("Stable key for retries of this clip"),
  prompt: z.string().trim().min(1).max(2_000),
  aspectRatio: VideoAspectRatio.default("16:9"),
  durationSeconds: VideoDuration.default(6),
});
export type GenerateVideoRequest = z.infer<typeof GenerateVideoRequest>;

export const VideoJobRef = z.strictObject({ jobId: z.uuid() });
export const VideoStatusRequest = VideoJobRef.extend({
  wakeWhenDone: z
    .boolean()
    .optional()
    .describe("Ask the PM or orchestrator wake queue to notify you when the MP4 is ready"),
});
export const VideoJobState = z.enum([
  "queued",
  "held",
  "submitting",
  "awaiting_confirmation",
  "running",
  "delivering",
  "completed",
  "failed",
  "cancelled",
]);
export type VideoJobState = z.infer<typeof VideoJobState>;

/** The session-visible receipt. Provider IDs and credentials are kept server-side. */
export const VideoJobStatus = VideoJobRef.extend({
  state: VideoJobState,
  connection: VideoConnectionId.optional(),
  model: z.string().optional(),
  reason: z.string().optional(),
  heldBy: z.array(BudgetHold).optional(),
  artifactId: z.uuid().optional(),
  relativePath: z.string().optional(),
  cancelAvailable: z.boolean(),
});
export type VideoJobStatus = z.infer<typeof VideoJobStatus>;

export const VideoJobSummary = VideoJobStatus.extend({
  sessionId: Id,
  projectId: Id.nullable(),
});
export const VideoJobsResponse = z.array(VideoJobSummary);
export type VideoJobsResponse = z.infer<typeof VideoJobsResponse>;

export const VideoConnectionsResponse = z.array(
  z.strictObject({
    id: VideoConnectionId,
    label: z.string(),
    model: z.string(),
    configured: z.boolean(),
    reason: z.string().optional(),
  }),
);
export type VideoConnectionsResponse = z.infer<typeof VideoConnectionsResponse>;

/** One media job's usage receipt, keyed by video job rather than an agent's model turn. */
export const VideoUsageReceipt = z.strictObject({
  jobId: z.uuid(),
  /** Images an engine made on an API key, recorded the same way (absent: a video). */
  kind: z.enum(["video", "image"]).optional(),
  threadId: Id,
  connection: VideoConnectionId,
  model: z.string().min(1),
  submittedAt: Timestamp,
  outputTokens: z.int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
});
export type VideoUsageReceipt = z.infer<typeof VideoUsageReceipt>;
