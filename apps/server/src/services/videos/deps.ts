import type {
  BudgetHold,
  BudgetTarget,
  ModelPrice,
  Session,
  VideoRouting,
} from "@agent-rishi/contracts";
import type { MediaEngineRegistry, VideoEngine } from "@agent-rishi/providers";
import type { StoredVideoJob } from "./jobs";

/** What the video queue needs of the rest of the server. */
export interface VideoServiceDeps {
  file: string;
  registry: MediaEngineRegistry<VideoEngine>;
  routing: (projectId: string | null) => VideoRouting;
  session: (id: string) => Session | undefined;
  projectAvailable: (projectId: string | null) => boolean;
  refusal: (engine: VideoEngine) => string | null;
  gate: (target: BudgetTarget) => BudgetHold[];
  prices?: () => readonly ModelPrice[];
  stage: (job: StoredVideoJob, bytes: Buffer) => void;
  staged: (job: StoredVideoJob) => boolean;
  /** Put what a job used in the ledger, once. */
  recordUsage: (job: StoredVideoJob) => void;
  deliver: (job: StoredVideoJob) => Promise<void>;
  completed?: (job: StoredVideoJob) => void;
  notify: (job: StoredVideoJob, reason: string) => void;
  heldChanged?: () => void;
  log?: (message: string) => void;
  now?: () => number;
}
