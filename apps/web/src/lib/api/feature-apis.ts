import type {
  AgentConfigDeleteResponse,
  AgentConfigDiff,
  AgentConfigDiffRequest,
  AgentConfigFileContent,
  AgentConfigListQuery,
  AgentConfigListResponse,
  AgentConfigLocator,
  AgentConfigWriteRequest,
  AgentConfigWriteResponse,
  AgentSkillListResponse,
  BrowserHistoryRequest,
  BrowserInput,
  BrowserNavigateResponse,
  BrowserOpenResponse,
  BrowserScreencastSettings,
  BrowserServerMessage,
  BrowserTabResponse,
  BrowserTabsResponse,
  BrowserViewportSize,
  Connection,
  CreateConnectionRequest,
  CreateVaultGrantRequest,
  CreateVaultItemRequest,
  DevServersResponse,
  GithubConnection,
  GithubIssueDetails,
  GithubIssuesResponse,
  GithubListQuery,
  GithubPrDetails,
  GithubPrDiff,
  GithubPrsResponse,
  GithubSyncStatus,
  HookChangeRequest,
  HookListResponse,
  HookWriteResponse,
  ImageEnginesResponse,
  ImageTestRequest,
  ImageTestResponse,
  ImportVaultEnvResponse,
  LoadedAgentConfig,
  LocalSttStatus,
  McpServerDiffRequest,
  McpServerListResponse,
  McpServerTarget,
  McpServerTestRequest,
  McpServerTestResult,
  McpServerUpsertRequest,
  McpServerWriteResponse,
  MergePrRequest,
  MergePrResponse,
  ModelCatalog,
  ModelPolicyResponse,
  ModelProfilesResponse,
  Notice,
  Overview,
  ProfileFile,
  ProjectStatus,
  RoleMessageResponse,
  SaveProfileRequest,
  SecretKey,
  SecretsStatus,
  Session,
  SessionGithubResponse,
  SetModelCapabilityRequest,
  SkillSwitchDiff,
  SkillSwitchRequest,
  SkillSwitchResponse,
  StartFreshRoleResponse,
  SttQuery,
  SttResponse,
  TelegramApprovalStatus,
  TelegramPairing,
  TriageIssueRequest,
  TriageIssueResult,
  TtsRequest,
  UpdateConnectionRequest,
  UpdateVaultItemRequest,
  UserInputInit,
  VaultAuditEntry,
  VaultGrant,
  VaultItem,
  VaultStatus,
  VideoConnectionsResponse,
  VideoJobStatus,
  VideoJobsResponse,
  VoiceListResponse,
  WhisperModelId,
} from "@agent-rishi/contracts";

/**
 * Feature APIs of the client that map one-to-one onto server routes: the session browser
 * (§12.2), agent configuration (§12.4), image generation (§12.5), cloud voice (§11.3) and
 * keychain secrets. Shapes are the contracts' own.
 */

// ------------------------------------------------------------------ session browser (§12.2)

export type BrowserConnection = "connecting" | "open" | "closed";

/** Options for the `/ws/browser` viewer socket. */
export interface BrowserChannelOptions extends BrowserScreencastSettings {
  /** Open the session's browser if it is not open yet. */
  open?: boolean;
  /**
   * This viewer is the desktop window, which shows native views itself (§17 Phase 2): opens
   * prefer native views and no frames come until `watch` (for a browser on the runner's
   * Chromium).
   */
  native?: boolean;
}

/** One live viewer of a session's browser (`/ws/browser`). */
export interface BrowserChannel {
  onMessage(listener: (msg: BrowserServerMessage) => void): () => void;
  onConnection(listener: (state: BrowserConnection) => void): () => void;
  /** Human input for the active tab (coordinates in displayed-frame space). */
  input(input: BrowserInput): void;
  watch(settings?: BrowserScreencastSettings): void;
  unwatch(): void;
  /** Open the session's browser now (optionally at `url`). */
  open(url?: string): void;
  /**
   * Report the size this viewer wants the page at; `claim` takes the viewport over from other
   * viewers. The latest size is re-sent after a reconnect.
   */
  viewport(size: BrowserViewportSize, claim?: boolean): void;
  /**
   * Answer page dialog `dialogId`: OK (`accept`) or Cancel; `promptText` is what a prompt
   * returns. Not queued while disconnected: false when it could not be sent.
   */
  dialog(dialogId: string, accept: boolean, promptText?: string): boolean;
  close(): void;
}

export interface BrowserApi {
  openChannel(sessionId: string, opts?: BrowserChannelOptions): BrowserChannel;
  /** `native`: the desktop window asks (prefer native views for a browser not open yet). */
  open(sessionId: string, url?: string, native?: boolean): Promise<BrowserOpenResponse>;
  close(sessionId: string): Promise<void>;
  tabs(sessionId: string): Promise<BrowserTabsResponse>;
  newTab(sessionId: string, url?: string): Promise<BrowserTabResponse>;
  closeTab(sessionId: string, tabId: string): Promise<void>;
  activateTab(sessionId: string, tabId: string): Promise<void>;
  navigate(sessionId: string, url: string, tabId?: string): Promise<BrowserNavigateResponse>;
  history(
    sessionId: string,
    action: BrowserHistoryRequest["action"],
    tabId?: string,
  ): Promise<{ url: string }>;
  viewport(sessionId: string, width: number, height: number): Promise<void>;
  openDevServer(sessionId: string, port: number, path?: string): Promise<BrowserTabResponse>;
  devServers(probe?: number[]): Promise<DevServersResponse>;
}

// ------------------------------------------------------------------ agent configuration (§12.4)

export interface AgentConfigApi {
  list(query: AgentConfigListQuery): Promise<AgentConfigListResponse>;
  read(locator: AgentConfigLocator): Promise<AgentConfigFileContent>;
  /** Create or overwrite; `create` refuses an existing file (409 `file_exists`). */
  write(
    req: AgentConfigWriteRequest,
    opts?: { create?: boolean },
  ): Promise<AgentConfigWriteResponse>;
  remove(
    locator: AgentConfigLocator,
    opts?: { folder?: boolean },
  ): Promise<AgentConfigDeleteResponse>;
  diff(req: AgentConfigDiffRequest): Promise<AgentConfigDiff>;
  listMcp(projectId: string | null): Promise<McpServerListResponse>;
  upsertMcp(req: McpServerUpsertRequest): Promise<McpServerWriteResponse>;
  removeMcp(target: McpServerTarget): Promise<McpServerWriteResponse>;
  /** Preview an upsert (with `spec`) or a removal (without). */
  diffMcp(req: McpServerDiffRequest): Promise<AgentConfigDiff>;
  /** Connect to a server (the saved one, or `spec` unsaved) and list its tools. */
  testMcp(req: McpServerTestRequest): Promise<McpServerTestResult>;
  /** Hooks in the settings files of providers that have them (user, plus the project's). */
  listHooks(projectId: string | null): Promise<HookListResponse>;
  /** Preview a hook change as a diff of its settings file. */
  diffHook(req: HookChangeRequest): Promise<AgentConfigDiff>;
  changeHook(req: HookChangeRequest): Promise<HookWriteResponse>;
  /** User skills, plus the project's, each with whether its provider's setting switches it off. */
  listSkills(projectId: string | null): Promise<AgentSkillListResponse>;
  /** Preview switching a skill on or off as a diff of the native file it writes. */
  diffSkillSwitch(req: SkillSwitchRequest): Promise<SkillSwitchDiff>;
  switchSkill(req: SkillSwitchRequest): Promise<SkillSwitchResponse>;
  /** What a session's provider loads from its working directory. */
  loaded(sessionId: string): Promise<LoadedAgentConfig>;
}

// ------------------------------------------------------------------ images, voice, secrets

export interface ImagesApi {
  engines(projectId?: string | null): Promise<ImageEnginesResponse>;
  test(req: ImageTestRequest): Promise<ImageTestResponse>;
}

export interface ApprovalChannelsApi {
  telegram(): Promise<TelegramApprovalStatus>;
  beginTelegramPairing(): Promise<TelegramPairing>;
  disconnectTelegram(): Promise<TelegramApprovalStatus>;
}

export interface VideoApi {
  connections(): Promise<VideoConnectionsResponse>;
  jobs(): Promise<VideoJobsResponse>;
  cancel(jobId: string): Promise<VideoJobStatus>;
}

export interface VoiceApi {
  /** ElevenLabs voices (409 `missing_api_key` without a key). */
  voices(): Promise<VoiceListResponse>;
  /** Spoken audio (`audio/mpeg`) from the server's ElevenLabs proxy. */
  tts(req: TtsRequest): Promise<Blob>;
  /** Transcribe recorded audio with a cloud engine or local Whisper (WAV for local). */
  stt(audio: Blob, query: SttQuery): Promise<SttResponse>;
  /** Local Whisper: runtime and model download status on the server. */
  localStatus(): Promise<LocalSttStatus>;
  /** Start (or join) downloading the runtime and a model. */
  downloadLocalModel(id: WhisperModelId): Promise<LocalSttStatus>;
  /** Cancel a model download or delete the downloaded model. */
  deleteLocalModel(id: WhisperModelId): Promise<LocalSttStatus>;
}

export interface SecretsApi {
  status(): Promise<SecretsStatus>;
  set(key: SecretKey, value: string): Promise<void>;
  remove(key: SecretKey): Promise<void>;
}

/** `/api/connections` (`docs/foundation.md` §4): API-key and OpenAI-compatible connections. */
export interface ConnectionsApi {
  list(): Promise<Connection[]>;
  create(req: CreateConnectionRequest): Promise<Connection>;
  update(id: string, req: UpdateConnectionRequest): Promise<Connection>;
  remove(id: string): Promise<void>;
  /** List its models again; a passing list makes it verified. */
  check(id: string): Promise<Connection>;
  /** The tool-call check of one of its models (§4.2), which costs a few tokens. */
  checkModel(id: string, model: string): Promise<Connection>;
}

/** `/api/models` (`docs/foundation.md` §5): capabilities and model profiles. */
export interface ModelsApi {
  /** Every known model, with its capabilities and what the active profile allows it for. */
  catalog(): Promise<ModelCatalog>;
  /** What the pickers need to follow the profile in use. */
  policy(): Promise<ModelPolicyResponse>;
  /** One profile file, for the editor (F7c). */
  profileFile(name: string): Promise<ProfileFile>;
  /** Save a profile file: a new one (`create`), or the one read (`digest`). */
  saveProfile(name: string, req: SaveProfileRequest): Promise<ProfileFile>;
  /** Delete a profile file (not the one in use). */
  removeProfile(name: string): Promise<void>;
  /** The profile files, the built-in profile and the one in use. */
  profiles(): Promise<ModelProfilesResponse>;
  /** Turn one capability of one model on or off; answers the catalog. */
  setCapability(req: SetModelCapabilityRequest): Promise<ModelCatalog>;
}

/** `/api/vault` (`docs/foundation.md` §3). Values go in, never out. */
export interface VaultApi {
  status(): Promise<VaultStatus>;
  items(): Promise<VaultItem[]>;
  create(req: CreateVaultItemRequest): Promise<VaultItem>;
  update(id: string, req: UpdateVaultItemRequest): Promise<VaultItem>;
  remove(id: string): Promise<void>;
  importEnv(text: string): Promise<ImportVaultEnvResponse>;
  grants(itemId?: string): Promise<VaultGrant[]>;
  grant(req: CreateVaultGrantRequest): Promise<VaultGrant>;
  revoke(grantId: string): Promise<void>;
  audit(query?: { itemId?: string; limit?: number }): Promise<VaultAuditEntry[]>;
}

// ------------------------------------------------------------------ orchestration (§8)

export type OrchestrationRole = "orchestrator" | "pm";

/** `/api/orchestration/*`: the orchestrator and PM chats, digests and notices. */
export interface OrchestrationApi {
  /** Create the role session if it does not exist yet (the PM needs `projectId`). */
  ensure(role: OrchestrationRole, projectId: string | null): Promise<Session | null>;
  /** Send to the orchestrator or a project's PM; creates the session on first use. */
  send(
    role: OrchestrationRole,
    projectId: string | null,
    input: UserInputInit,
    whenBusy?: "queue" | "steer" | "reject",
  ): Promise<RoleMessageResponse>;
  /**
   * "Start fresh": archive the role session `sessionId` (read-only, kept) and start a new one on
   * the provider and model the settings name. 409 while a turn runs or a question is open.
   */
  startFresh(
    role: OrchestrationRole,
    projectId: string | null,
    sessionId: string,
  ): Promise<StartFreshRoleResponse>;
  projectStatus(projectId: string): Promise<ProjectStatus>;
  overview(): Promise<Overview>;
  notices(query?: {
    projectId?: string;
    target?: OrchestrationRole;
    limit?: number;
  }): Promise<Notice[]>;
}

// ------------------------------------------------------------------ GitHub (§9)

export type GithubState = GithubListQuery["state"];

/** `/api/github/connection`, `/api/projects/:id/github/*`, `/api/prs/:id`, session GitHub. */
export interface GithubApi {
  connection(): Promise<GithubConnection>;
  issues(projectId: string, state?: GithubState): Promise<GithubIssuesResponse>;
  prs(projectId: string, state?: GithubState): Promise<GithubPrsResponse>;
  /** One issue, fresh from GitHub, with its latest comments. */
  issue(projectId: string, number: number): Promise<GithubIssueDetails>;
  sync(projectId: string): Promise<GithubSyncStatus>;
  /** `prId` is `<projectId>:<number>` (`githubPrId`). */
  pr(prId: string): Promise<GithubPrDetails>;
  /** Every changed file of a PR with its patch, at the PR's current head. */
  prDiff(prId: string): Promise<GithubPrDiff>;
  merge(prId: string, req?: Partial<MergePrRequest>): Promise<MergePrResponse>;
  session(sessionId: string): Promise<SessionGithubResponse>;
  triage(
    projectId: string,
    number: number,
    req: Pick<TriageIssueRequest, "decision"> & Partial<TriageIssueRequest>,
  ): Promise<TriageIssueResult>;
}
