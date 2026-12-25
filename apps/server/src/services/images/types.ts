import type { Artifact, Role } from "@agent-rishi/contracts";
import type { ImageAspectRatio, ImageQuality } from "@agent-rishi/providers";

export interface GenerateImagesRequest {
  sessionId: string;
  role: Role;
  prompt: string;
  aspectRatio?: ImageAspectRatio;
  size?: string;
  quality?: ImageQuality;
  count?: number;
  referenceImages?: string[];
  outputPath?: string;
  signal?: AbortSignal;
}

export interface GeneratedImage {
  path: string;
  /** Relative to the session's working directory, when inside it. */
  relativePath: string | null;
  artifact: Artifact;
}

export interface GenerateImagesResult {
  images: GeneratedImage[];
  engine: string;
  model: string;
  revisedPrompt?: string;
}
