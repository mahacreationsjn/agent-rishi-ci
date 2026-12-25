import { z } from "zod";
import { GitHubPrRef } from "./common";

/** Protected areas parsed from the vision: path globs and topics that always need a human. */
export const ProtectedAreas = z.object({
  globs: z.array(z.string()),
  topics: z.array(z.string()),
  /** Bullets that name no path or topic Agent Rishi can look for; nothing merges by itself then. */
  unclear: z.array(z.string()).optional(),
});
export type ProtectedAreas = z.infer<typeof ProtectedAreas>;

export const ParsedVision = z.object({
  goals: z.array(z.string()),
  users: z.array(z.string()),
  principles: z.array(z.string()),
  outOfScope: z.array(z.string()),
  qualityBar: z.array(z.string()),
  protectedAreas: ProtectedAreas,
});
export type ParsedVision = z.infer<typeof ParsedVision>;

/** `GET /api/projects/:id/vision`: the template when the file does not exist yet. */
export const VisionResponse = z.object({
  path: z.string(),
  exists: z.boolean(),
  contents: z.string(),
  parsed: ParsedVision,
  /**
   * After a save in a GitHub project: the pull request (`agent-rishi/vision`) that commits the
   * vision, so agents' worktrees (cut from the default branch) get it once it merges.
   */
  pr: GitHubPrRef.nullable().optional(),
  /** Why the vision could not be committed to GitHub (it is still saved locally). */
  shareError: z.string().nullable().optional(),
});
export type VisionResponse = z.infer<typeof VisionResponse>;

/** `PUT /api/projects/:id/vision`. */
export const PutVisionRequest = z.object({ contents: z.string().min(1).max(200_000) });
export type PutVisionRequest = z.infer<typeof PutVisionRequest>;
