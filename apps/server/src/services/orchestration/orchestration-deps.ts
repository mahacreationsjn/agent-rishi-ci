import type { ProjectStatus, Session } from "@agent-rishi/contracts";
import type { Db } from "../../db/client";
import type { EventStore } from "../../events/store";
import type { SettingsStore } from "../../settings-store";
import type { ArtifactService } from "../artifacts";
import type { TrustedAuthors } from "../github/review-trust";
import type { InboxService } from "../inbox-service";
import type { ChatMemoryDeps } from "../memory/chat-memory";
import type { ProjectService } from "../projects/project-service";
import type { RunnerPort } from "../runner-port";
import type { SessionRepo } from "../sessions/repo";
import type { SessionService } from "../sessions/session-service";
import type { AutomationPort, GithubPort } from "./ports";
import type { WakeSchedulerOptions } from "./wake-scheduler";

export interface OrchestrationOptions {
  wake?: WakeSchedulerOptions;
  /** Default `ask_pm` wait (3 minutes). */
  askTimeoutMs?: number;
  /** Waits before waking a role session again after a failed turn (`NoticeDelivery`). */
  failedTurnRetryMs?: number[];
  /** Shortest `schedule_wakeup` wait (default 1 minute). */
  wakeupMinDelayMs?: number;
}

export interface OrchestrationDeps {
  db: Db;
  store: EventStore;
  repo: SessionRepo;
  sessions: SessionService;
  projects: ProjectService;
  inbox: InboxService;
  settings: Pick<SettingsStore, "get">;
  /** The home runner, whose providers the orchestrator and the PMs can run on. */
  runner: Pick<RunnerPort, "isConnected" | "providers">;
  /** Saves the pasted images of a conflicting start before it is recorded. */
  artifacts: Pick<ArtifactService, "externalizeAttachments">;
  github?: GithubPort;
  /** The project's trusted authors, whose PR reviews count without write access. Default: none. */
  trustedAuthors?: TrustedAuthors;
  automation?: AutomationPort;
  /** The user's IANA timezone (the usage settings', else the machine's). Default: the machine's. */
  timezone?: () => string;
  /** Ids of the providers ready for new work (installed, signed in), for a role's fallback. */
  readyProviders?: () => Promise<string[]>;
  /** Whether the model profile allows a provider's default model for agent work (§5). */
  modelAllowed?: (providerId: string, role: Session["role"]) => boolean;
  /** The factory loop of a project, for the status digest (null outside the factory modes). */
  factoryLoop?: (projectId: string) => ProjectStatus["factory"];
  planningRuns?: (projectId: string) => ProjectStatus["planning"];
  teamRuns?: (projectId: string) => ProjectStatus["teams"];
  lessons?: ChatMemoryDeps["lessons"];
  knownValues?: ChatMemoryDeps["knownValues"];
  options?: OrchestrationOptions;
  log?: (message: string) => void;
}
