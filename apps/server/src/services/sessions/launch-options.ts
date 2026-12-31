import type {
  BudgetHold,
  BudgetTarget,
  Session,
  TokenSaverSettings,
  UserInput,
  WorkspaceRequest,
} from "@agent-rishi/contracts";
import type { SandboxService } from "../../execution/sandboxes";
import type { McpTokenStore } from "../../mcp/tokens";
import type { ArtifactService } from "../artifacts";
import type { ConnectionService } from "../connections/connection-service";
import type { GitBroker } from "../git-broker";
import type { InboxService } from "../inbox-service";
import type { ModelService } from "../models/model-service";
import type { NewestModelService } from "../models/newest-model";
import type { ProjectService } from "../projects/project-service";
import type { RunnerDeps } from "../runner-port";
import type { VaultSessionEnv } from "../vault/session-env";
import type { OperationOrder } from "./claims";
import type { SpendReservationPort } from "./launcher-helpers";
import type { Outbox } from "./outbox";
import type { PendingStart, RoutableStart, SessionRepo } from "./repo";
import type { ToolKindsSync } from "./tool-kinds-sync";

export interface LauncherDeps extends RunnerDeps {
  repo: SessionRepo;
  projects: ProjectService;
  inbox: InboxService;
  /**
   * Agent Rishi's data directory (§6), sent with every session so the agent's policy guards the
   * credential files in it (`SessionOptions.agentRishiHome`, §15).
   */
  home: string;
  /**
   * Where each session's artifacts live: its folder is sent with it, so the agent may read its
   * own screenshots without asking (`SessionOptions.artifactsDir`, §11.2).
   */
  artifacts?: Pick<ArtifactService, "sessionDir">;
  /** `<home>/wt`: worktrees live in `wt/<project>/<session>` (§6). */
  worktreesDir: string;
  /** `<home>/orchestrator`: the orchestrator's working directory (§8.1). */
  orchestratorDir: string;
  /** Issues the per-session MCP token handed to the agent (§8.3). */
  tokens: McpTokenStore;
  /** The owning team run must still have this step bound before opening a privileged session. */
  teamPermissionActive?: (session: Session) => boolean;
  log?: (message: string) => void;
  /** How long to wait for the runner before failing a start. */
  connectTimeoutMs?: number;
  /** Clone URLs and brokered credentials for runners that don't share this disk (§9). */
  git?: GitBroker;
  /** Sandboxes for projects whose sessions run in containers (`docs/remote-runners.md` §8). */
  sandboxes?: Pick<SandboxService, "wants" | "place" | "release">;
  /** The owner's tool kinds (`docs/foundation.md` §7): each start and resume carries them. */
  toolKinds?: Pick<ToolKindsSync, "run">;
  /** The token saver settings (`Settings.tokenSaver`, #602); absent means off. */
  tokenSaver?: () => TokenSaverSettings;
  /**
   * Reads a connection session's key for each start (`SessionOptions.apiConnection`), and runs
   * the tool-call check on its model at its first start when that model has none yet.
   */
  connections?: Pick<ConnectionService, "sessionConnection"> &
    Partial<Pick<ConnectionService, "ensureToolCheck">>;
  /** The Vault's environment secrets a session's grants cover (`docs/foundation.md` §3.1). */
  secretEnv?: Pick<VaultSessionEnv, "open">;
  /**
   * The model profile (`docs/foundation.md` §5), checked again at every start and resume: one
   * changed since the session was made refuses it from then on. Absent: allow all.
   */
  models?: Pick<ModelService, "assertAllowed">;
  /** Guards `followNewest` sessions against their target runner's own model list (#156). */
  newestModel?: Pick<NewestModelService, "guardLaunchModel" | "recordWorkingModel">;
  budgetGate?: (target: BudgetTarget) => BudgetHold[];
  spendReservations?: SpendReservationPort;
  outbox?: Outbox;
  order?: OperationOrder;
  onHeldChanged?: () => void;
}

/**
 * A fork's start (§9): its worktree branches from the source's branch (`WorkspaceRequest.baseRef`),
 * then gets the source's latest checkpoint as uncommitted changes; its pull request still
 * targets the source's base branch.
 */
export interface LaunchFork {
  /** The branch the fork's pull request targets (the source's base branch). */
  baseBranch: string | null;
  /** The source's latest checkpoint; omitted when it has none yet. */
  restoreCheckpoint?: { sessionId: string; index: number };
  /** Take over an existing worktree as its owner (factory builder switch at a usage limit). */
  takeOverWorktree?: boolean;
}

export interface ResumedDelivery {
  messageId: string;
  previousStatus: Session["status"];
}

/** What a start needs: the first input, the workspace to prepare and, for a fork, its plan. */
export interface LaunchOptions {
  input?: UserInput;
  /** Externalized copy of `input` kept in `pending` if a late hold defers the start. */
  storedInput?: UserInput;
  workspace: WorkspaceRequest;
  fork?: LaunchFork;
  operationId?: string;
  orderKey?: number;
  routable?: RoutableStart;
  factoryOwned?: PendingStart["factoryOwned"];
  roleOwned?: PendingStart["roleOwned"];
  automationOwned?: true;
  triageItemId?: string;
  beforeDispatch?: (session: Session) => void;
  resumedDelivery?: ResumedDelivery;
}
