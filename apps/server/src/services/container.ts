import { homedir } from "node:os";
import { join } from "node:path";
import {
  type BudgetTarget,
  type ManagedModelProfile,
  messageFrom,
  type Session,
} from "@agent-rishi/contracts";
import {
  GeminiVideoEngine,
  type ImageEngineRegistry,
  MediaEngineRegistry,
  type VideoEngine,
} from "@agent-rishi/providers";
import type { Db } from "../db/client";
import type { EventStore } from "../events/store";
import type { TargetAdapters } from "../execution/remote-adapter";
import type { RemoteTargets } from "../execution/remote-targets";
import { noSandboxes, type SandboxService } from "../execution/sandboxes";
import { ToolRegistry } from "../mcp/registry";
import { McpTokenStore } from "../mcp/tokens";
import { allTools } from "../mcp/tools";
import type { HomePaths } from "../paths";
import type { SettingsStore } from "../settings-store";
import { AgentConfigService } from "./agent-config/agent-config-service";
import { reportedCommands } from "./agent-config/slash-commands";
import { approvalOffer } from "./approval-channels/offers";
import { type TelegramApi, telegramApi } from "./approval-channels/telegram-api";
import { TelegramApprovals } from "./approval-channels/telegram-service";
import { ArtifactService } from "./artifacts";
import { AutomationService, type AutomationServiceDeps } from "./automations/automation-service";
import { TriageSettler } from "./automations/triage-settle";
import { BrowserService } from "./browser/browser-service";
import type { CliUpdateService } from "./cli-updates";
import { ConnectionService } from "./connections/connection-service";
import { StaleKeys } from "./connections/stale-keys";
import { createCliUpdates, createUpdates, defaultImageEngines } from "./container-defaults";
import { ServiceError } from "./errors";
import { type Exec, runTool } from "./exec";
import { ExecutionTargetService } from "./execution/target-service";
import { type FactoryOptions, FactoryService } from "./factory/factory-service";
import { type FactoryGithub, GithubFactoryPort } from "./factory/github-port";
import { takes } from "./factory/intake";
import { lessonsReady } from "./factory/lessons";
import { FILE_RESET_NOTICES, reportFileReset } from "./file-reset-notice";
import { ConfigFiles } from "./files/config-files";
import { createGitBroker, type GitBroker } from "./git-broker";
import { GithubService, type GithubServiceDeps } from "./github/github-service";
import { projectTrustedAuthors } from "./github/review-trust";
import { ImageService } from "./images/image-service";
import { imageLedger } from "./images/spend";
import { InboxService } from "./inbox-service";
import { RunFailedSettler } from "./inbox-settle";
import { teamGithubIssuesAccess } from "./integrations/github-issues";
import { createModelServices, type NewestModelService } from "./models/newest-model-wiring";
import { RoutingService, type Runnable } from "./models/routing";
import { UsageLimits } from "./models/usage-limits";
import { GithubServicePort } from "./orchestration/github-port";
import type { OrchestrationOptions } from "./orchestration/orchestration-deps";
import { OrchestrationService } from "./orchestration/orchestration-service";
import type { AutomationPort, GithubPort } from "./orchestration/ports";
import { ensureLocalOwner } from "./owner";
import { agentSandbox } from "./projects/agent-sandbox";
import { ProjectService } from "./projects/project-service";
import { ProjectRedetector } from "./projects/redetector";
import { ProviderHistoryService } from "./providers/history";
import {
  defaultModelOf,
  isRemoteRunner,
  type RunnerPort,
  type RunnerRouter,
  singleRunner,
} from "./runner-port";
import type { SecretStore } from "./secrets";
import { AutoRetry, type AutoRetryDeps } from "./sessions/auto-retry";
import { ChecksLoop } from "./sessions/checks-loop";
import { DispatchClaims, OperationOrder } from "./sessions/claims";
import { settleContinuation } from "./sessions/continuations";
import { GeneratedImages } from "./sessions/generated-images";
import { SessionLauncher } from "./sessions/launcher";
import { SessionLifecycle } from "./sessions/lifecycle";
import { Outbox } from "./sessions/outbox";
import { PrFeedbackService } from "./sessions/pr-feedback";
import { QuestionBroker } from "./sessions/questions";
import { QueueService } from "./sessions/queue";
import { SessionRecovery } from "./sessions/recovery";
import { SessionRepo } from "./sessions/repo";
import { SessionService } from "./sessions/session-service";
import { ToolKindsSync } from "./sessions/tool-kinds-sync";
import { UnwatchedApprovals, type UnwatchedApprovalsDeps } from "./sessions/unwatched-approvals";
import { worktreeReader } from "./sessions/worktree-at";
import { WorktreeCleanup, type WorktreeCleanupDeps } from "./sessions/worktree-cleanup";
import { ClaudeSdkService } from "./setup/claude-sdk";
import { type DetectProviders, runnerProviderDetection } from "./setup/provider-detection";
import { SetupService } from "./setup/setup-service";
import { execLocate, type Locate } from "./setup/tool-lookup";
import { offeredModels } from "./teams/parallel-families";
import { SessionPlanningModels } from "./teams/planning-models";
import { passOnPlanningNews } from "./teams/planning-news";
import { PlanningService } from "./teams/planning-service";
import { RoleTemplateCatalog } from "./teams/role-catalog";
import { teamHoldsReader } from "./teams/team-budgets";
import { TeamCatalog } from "./teams/team-catalog";
import { TeamService } from "./teams/team-service";
import { TeamStarts } from "./teams/team-start";
import type { SelfUpdateHost, Updates } from "./updates/service";
import { billingFromSetup } from "./usage/billing";
import { BudgetRelease } from "./usage/release";
import { UsageService, type UsageServiceOptions } from "./usage/usage-service";
import { ProviderUtilityService, runnerOneShot, type UtilityService } from "./utility";
import { utilityHold, utilityLedger, utilityRoutes } from "./utility-wiring";
import { sessionEnvOf } from "./vault/session-env";
import { VaultService } from "./vault/vault-service";
import { videoDelivery } from "./videos/delivery";
import { VideoService } from "./videos/video-service";
import { LocalSttService, type LocalSttServiceDeps } from "./voice/local/local-stt-service";
import { ELEVENLABS_SPEECH_ENGINE, VoiceService } from "./voice/voice-service";
import { WaitingModels } from "./waiting/waiting-models";
import { WaitingService } from "./waiting/waiting-service";
import { WorkbenchService } from "./workbench/workbench-service";
import { remoteWorkspaceFs, type WorkspaceFs, workspaceFsFor } from "./workspace-fs/workspace-fs";

export interface ServicesOptions {
  db: Db;
  store: EventStore;
  settings: SettingsStore;
  paths: HomePaths;
  managedModelProfile?: ManagedModelProfile;
  /** The home runner: provider detection, utility jobs, orchestrator and PMs. */
  runner: RunnerPort;
  /** Routes each session to its own runner (`docs/remote-runners.md` §8); default: `runner`. */
  runners?: RunnerRouter;
  /** Clone URLs and brokered git credentials for sandbox runners (§9); tests inject one. */
  gitBroker?: GitBroker;
  /**
   * Containers for projects whose sessions run in them (`docs/remote-runners.md` §8); made by
   * the server next to its runner hub. Without it every project runs locally.
   */
  sandboxes?: SandboxService;
  /** Sessions in WSL and SSH targets, and how those are reached. */
  remoteTargets?: RemoteTargets;
  targetAdapters?: TargetAdapters;
  secrets: SecretStore;
  /**
   * The Vault, opened by the server. Without one a Vault over `secrets` is made but not opened,
   * so it stays unavailable (tests that don't use it).
   */
  vault?: VaultService;
  /** Connections' model-listing transport (tests point it at a stub). */
  connections?: { fetch?: typeof fetch };
  exec?: Exec;
  /** Finds gh for the setup checks (tests fake it with `exec`). */
  locate?: Locate;
  /**
   * The agent providers' detection setup displays (default: the runner's `provider.detect`);
   * tests that fake CLIs give their own.
   */
  detectProviders?: DetectProviders;
  /** Picks up PATH changes before a setup re-check (tests that pin PATH pass a no-op). */
  refreshPath?: () => Promise<unknown>;
  utility?: UtilityService;
  /** Default clone location (`~/agent-rishi-projects`). */
  projectsDir?: string;
  /** User home for provider config roots (`~/.claude`, `~/.codex`). */
  userHome?: string;
  /** How long `ask_user` waits before returning "pending" (default 4 minutes). */
  askUserWaitMs?: number;
  /** Image engines (§12.5); Codex, Gemini and OpenAI with keychain API keys by default. */
  imageEngines?: ImageEngineRegistry;
  /** Video engines can be injected for deterministic tests. */
  videoEngines?: MediaEngineRegistry<VideoEngine>;
  telegramApi?: TelegramApi;
  /** Cloud voice API base URLs (tests point them at a local stub). */
  voice?: { elevenLabsBaseUrl?: string; openAiBaseUrl?: string };
  /** Local Whisper downloads and runtime (tests serve fixtures and inject a fake runtime). */
  localStt?: Pick<
    LocalSttServiceDeps,
    "fetch" | "platform" | "runtimePins" | "models" | "loadRuntime" | "idleUnloadMs"
  >;
  /** Orchestration seams and timings (§8): GitHub and automation ports, wake debounce. */
  orchestration?: OrchestrationOptions & { github?: GithubPort; automation?: AutomationPort };
  /** GitHub API transport and poll intervals (tests point them at a fake GitHub). */
  github?: Pick<GithubServiceDeps, "fetch" | "baseUrl" | "idleIntervalMs" | "activeIntervalMs">;
  /** Automation clock, scheduler timings and file rescans (tests). */
  automations?: Pick<
    AutomationServiceDeps,
    "now" | "scheduler" | "templatesDir" | "editionTemplates" | "rescanMs" | "fetch"
  >;
  /** Factory loop timings and its GitHub port (§10.1; tests pass a scripted GitHub). */
  factory?: FactoryOptions & { github?: FactoryGithub };
  /** How the hosting process was started and how it restarts into another version (§16). */
  selfUpdate?: SelfUpdateHost;
  /** Update check transport (tests). */
  updates?: { fetch?: typeof fetch; intervalMs?: number };
  /** Worktree cleanup clock and sweep timings (tests). */
  worktreeCleanup?: Pick<WorktreeCleanupDeps, "now" | "intervalMs" | "initialDelayMs">;
  /** Unwatched approvals: how long they wait for the user (tests shorten it). */
  unwatchedApprovals?: Pick<UnwatchedApprovalsDeps, "waitMs" | "now">;
  /** Shorter retry waits (tests). */
  autoRetry?: Pick<AutoRetryDeps, "delaysMs" | "usageMarginMs">;
  /** Usage clock and enforcement switch (§8, F10b; tests). */
  usage?: Pick<UsageServiceOptions, "now" | "enforceBudgets">;
  log?: (message: string) => void;
}

/** Every application service, wired together. Routes and the realtime hub use these. */
export interface AppServices {
  /** Whether the session's agent runs in the agent sandbox, with a temp folder of its own. */
  sandboxed: (session: Session) => boolean;
  db: Db;
  store: EventStore;
  settings: SettingsStore;
  paths: HomePaths;
  /** The home runner (global work). Session work goes through `runners.forSession`. */
  runner: RunnerPort;
  /** Which runner serves each session. */
  runners: RunnerRouter;
  /** The owner's tool kinds (`docs/foundation.md` §7) on every session's runner. */
  toolKinds: ToolKindsSync;
  /** Execution backends and the sandboxes of projects whose sessions run in containers. */
  sandboxes: SandboxService;
  /** Server-side registry of execution targets (`local`, `docker`, `wsl`, `ssh`). */
  executionTargets: ExecutionTargetService;
  remoteTargets?: RemoteTargets;
  secrets: SecretStore;
  /** Secrets agents use, applied for them (`docs/foundation.md` §3). */
  vault: VaultService;
  /** API-key and OpenAI-compatible connections (`docs/foundation.md` §4). */
  connections: ConnectionService;
  /** Capabilities and model profiles (`docs/foundation.md` §5). */
  models: ReturnType<typeof createModelServices>["models"];
  newestModel: NewestModelService;
  roleTemplates: RoleTemplateCatalog;
  teams: TeamService;
  planning: PlanningService;
  utility: UtilityService;
  projects: ProjectService;
  /** Re-detects projects' git checkout and GitHub remote (§9): on demand, on start, after turns. */
  redetector: ProjectRedetector;
  sessionRepo: SessionRepo;
  sessions: SessionService;
  /** The queued-message tray: list, edit, delete and send-now. */
  queue: QueueService;
  lifecycle: SessionLifecycle;
  recovery: SessionRecovery;
  questions: QuestionBroker;
  mcpTokens: McpTokenStore;
  /** Agent Rishi's tool registry (§8.3), exposed over MCP and to API handlers. */
  tools: ToolRegistry;
  workbench: WorkbenchService;
  inbox: InboxService;
  /** Settles failed runs whose work moved on (§11.1), at startup and as work changes. */
  inboxSettler: RunFailedSettler;
  /** Resolves triage decisions whose issue closed on GitHub (§11.1). */
  triageSettler: TriageSettler;
  artifacts: ArtifactService;
  /** Session browsers in the runner (§12.2), for the panel and the agent tools. */
  browser: BrowserService;
  /** `generate_image` engines, caps and the settings test (§12.5). */
  images: ImageService;
  video: VideoService;
  telegram: TelegramApprovals;
  /** Optional cloud text to speech and transcription (§11.3). */
  voice: VoiceService;
  /** Local Whisper: runtime and model downloads, and transcription (§11.3). */
  localStt: LocalSttService;
  /** Update checks and one-click self-update (§16; the desktop app's own updater, §17). */
  updates: Updates;
  /** Agent CLI version checks, safe updates and WSL/SSH version reporting. */
  cliUpdates: CliUpdateService;
  setup: SetupService;
  /** Claude Code support: the Claude Agent SDK, installed on demand (§14). */
  claudeSdk: ClaudeSdkService;
  configFiles: ConfigFiles;
  /** Provider memory, skills, subagents and MCP servers (§12.4). */
  agentConfig: AgentConfigService;
  /** Orchestrator and PM sessions, digests, notices, conflicts (§8). */
  orchestration: OrchestrationService;
  /** GitHub connection, issue/PR sync, PRs and evidence (§9). */
  github: GithubService;
  /** Usage and cost reports, budgets and rate limits (§12.6). */
  usage: UsageService;
  /** Releases held work once its budgets allow it (§8, F10b). */
  budgetRelease: BudgetRelease;
  /** Unified "Why is this waiting?" view and grouped outage notices. */
  waiting: WaitingService;
  waitingModels: WaitingModels;
  /** Automations: definitions, scheduler, runs and issue triage (§10). */
  automations: AutomationService;
  /** Autonomy modes and the dark-factory loop (§10.1). */
  factory: FactoryService;
  /** Session archive and worktree cleanup (§9). */
  worktreeCleanup: WorktreeCleanup;
  /** Denies approvals nobody is there to answer, so unattended work never waits forever. */
  unwatchedApprovals: UnwatchedApprovals;
  /** Images made with a provider's own tools: stored as artifacts and shown inline. */
  generatedImages: GeneratedImages;
  /** CI failures, requested changes and conflicts sent to user-started sessions' agents (§9). */
  prFeedback: PrFeedbackService;
  /** Continues agent sessions after transient failures and usage limits. */
  autoRetry: AutoRetry;
  /** "Keep going until checks pass": runs a session's frozen checks after each turn (§9). */
  checksLoop: ChecksLoop;
  /** Hides Agent Rishi's conversations from providers' own apps (Settings → Providers). */
  providerHistory: ProviderHistoryService;
  userHome: string;
  /** A session's files, on the server's disk or its runner's (`docs/remote-runners.md` §10). */
  workspaceFs(session: Session): WorkspaceFs;
}

export function createServices(opts: ServicesOptions): AppServices {
  const exec = opts.exec ?? runTool;
  const userHome = opts.userHome ?? homedir();
  const runners = opts.runners ?? singleRunner(opts.runner);
  const sandboxes = opts.sandboxes ?? noSandboxes(opts.db, opts.runner);
  const utility =
    opts.utility ??
    new ProviderUtilityService({
      settings: () => opts.settings.get(),
      // Under the owner's tool kinds (§7); `toolKinds` is made below.
      oneShot: runnerOneShot(opts.runner, (runner, send) => toolKinds.run(runner, send)),
      // The model profile's `utility` rules (`docs/foundation.md` §5); `models` is made below.
      refusal: (provider, model) =>
        models.refusal({ provider, model: model ?? null }, "utility", { unnamedDefault: true }),
      // The utility model's routing list (§6); `routing` is made below.
      routes: () => utilityRoutes(routing),
      // What small jobs use is in Usage and budgets; a spent budget skips them. `usage` is made below.
      held: utilityHold((target) => usage.budgetGate(target)),
      record: utilityLedger(opts.store),
    });
  const executionTargets = new ExecutionTargetService({
    db: opts.db,
    home: opts.paths.home,
    adapters: opts.targetAdapters,
  });
  executionTargets.ensureBuiltins();
  const projects = new ProjectService({
    db: opts.db,
    store: opts.store,
    exec,
    projectsDir: opts.projectsDir ?? join(userHome, "agent-rishi-projects"),
    targets: executionTargets,
  });
  const sessionRepo = new SessionRepo(opts.db, opts.store);
  const artifacts = new ArtifactService(opts.db, opts.store, opts.paths.artifacts);
  const outbox = new Outbox(opts.db, opts.store);
  const claims = new DispatchClaims();
  const order = new OperationOrder(opts.db);
  const mcpTokens = new McpTokenStore(opts.db);
  const questions = new QuestionBroker({
    db: opts.db,
    store: opts.store,
    waitMs: opts.askUserWaitMs,
    queueAnswer: (sessionId, requestId, text, by, event) => {
      if (!sessions) throw new Error("Session service not ready");
      const input = by === "pm" ? messageFrom("pm", text) : { text, attachments: [] };
      sessions.queueAnswer(sessionId, requestId, input, by, event);
    },
  });
  let sessions: SessionService | undefined;
  const inbox = new InboxService(opts.db, opts.store, () => (sessionId, requestId, response) => {
    if (!sessions) throw new Error("Session service not ready");
    return sessions.respond(sessionId, { requestId, response });
  });
  outbox.setSettlement((message, reason) => settleContinuation(opts.db, inbox, message, reason));
  // Runners that don't share this disk clone the project and get git credentials per operation
  // (§9.2). The token is read when an operation needs it, from the GitHub connection below.
  const gitBroker =
    opts.gitBroker ??
    createGitBroker({ exec, token: async () => (await github.auth.token())?.value ?? null });
  const owner = ensureLocalOwner(opts.db);
  const vault = opts.vault ?? new VaultService({ db: opts.db, keys: opts.secrets, owner });
  const secretEnv = sessionEnvOf(vault, runners, opts.log);
  const connections = new ConnectionService({
    db: opts.db,
    vault,
    owner,
    fetch: opts.connections?.fetch,
    log: opts.log,
  });
  const imageEngines = opts.imageEngines ?? defaultImageEngines(opts.secrets);
  const videoEngines =
    opts.videoEngines ??
    new MediaEngineRegistry<VideoEngine>("video", [
      new GeminiVideoEngine(() => opts.secrets.get("gemini.apiKey")),
    ]);
  let setupRef: SetupService | undefined;
  let usageRef: UsageService | undefined;
  const { models, newestModel } = createModelServices({
    ...opts,
    inbox,
    runners,
    connections,
    mediaEngines: [...imageEngines.list(), ...videoEngines.list(), ELEVENLABS_SPEECH_ENGINE],
    setup: () => setupRef,
    usage: () => usageRef,
  });
  // Routing (§6): whether a CLI can take new work is the factory's provider availability, made
  // below; until then (and before providers are detected) every loaded CLI counts as ready.
  let runnable: ((provider: string) => Runnable) | undefined;
  // Usage limits as sessions meet them, by sign-in or connection (§6, F8b).
  const usageLimits = new UsageLimits({ session: (id) => sessionRepo.find(id)?.session });
  opts.store.subscribe((events) => usageLimits.onEvents(events));
  const routing = new RoutingService({
    limited: (source) => usageLimits.limited(source),
    settings: () => opts.settings.get(),
    providers: () => opts.runner.providers(),
    connected: () => opts.runner.isConnected(),
    connections: () => connections.list(),
    refusal: (target, capability, o) => models.refusal(target, capability, o),
    runnable: (provider) => runnable?.(provider) ?? { runnable: true, reason: null, until: null },
  });
  const toolKinds = new ToolKindsSync({
    settings: () => opts.settings.get(),
    runners: () => runners.all?.() ?? [opts.runner],
    log: opts.log,
  });
  const launcher = new SessionLauncher({
    toolKinds,
    connections,
    secretEnv,
    models,
    newestModel,
    repo: sessionRepo,
    projects,
    runner: opts.runner,
    runners,
    inbox,
    home: opts.paths.home,
    artifacts,
    worktreesDir: opts.paths.worktrees,
    orchestratorDir: opts.paths.orchestrator,
    tokens: mcpTokens,
    teamPermissionActive: (session) => teams.permitsSession(session),
    git: gitBroker,
    sandboxes,
    outbox,
    order,
    tokenSaver: () => opts.settings.get().tokenSaver,
    log: opts.log,
  });
  // Before the session service: a start in a project the start-up check hasn't reached checks it.
  const redetector = new ProjectRedetector({
    projects,
    store: opts.store,
    repo: sessionRepo,
    onGithubChanged: (projectId) => github.sync.soon(projectId, { now: true }),
    log: opts.log,
  });
  sessions = new SessionService({
    newestModel,
    toolKinds,
    models,
    routing,
    repo: sessionRepo,
    projects,
    runner: opts.runner,
    runners,
    inbox,
    artifacts,
    settings: opts.settings,
    launcher,
    outbox,
    claims,
    order,
    questions,
    tokens: mcpTokens,
    utility,
    sandboxes,
    projectChecks: redetector,
    connections,
  });
  const checksLoop = new ChecksLoop({
    db: opts.db,
    store: opts.store,
    repo: sessionRepo,
    project: (id) => projects.list({ includeArchived: true }).find((p) => p.id === id),
    sandbox: (project, runner) => agentSandbox(projects, project, runner),
    runnerOf: (id) => runners.forSession(id),
    send: (id, input) => sessions.send(id, { input, whenBusy: "queue" }, "agent-rishi"),
    hasPendingMessage: (id) => sessions.hasOutbox(id) || sessions.isDelivering(id),
    hasHeldOwnerMessage: (id) => sessions.hasHeldOwnerMessage(id),
    queueRepair: (id, input, turnId, threadId, event) =>
      sessions.queueChecksRepair(id, input, turnId, threadId, event),
    log: opts.log,
  });
  sessions.setCheckRuns(checksLoop);
  const queue = new QueueService({
    outbox,
    repo: sessionRepo,
    sessions,
    artifacts,
    providers: (sessionId) => runners.forSession(sessionId).providers(),
    onChanged: () => {
      usage.syncHeldSummaries();
      budgetRelease.wake();
    },
  });
  const lifecycle = new SessionLifecycle({
    staleKeys: new StaleKeys({
      runner: opts.runner,
      runners,
      repo: sessionRepo,
      stale: (s) => connections.staleKey(s, true) || secretEnv.stale(s, true),
      log: opts.log,
    }),
    db: opts.db,
    store: opts.store,
    repo: sessionRepo,
    sessions,
    settings: opts.settings,
    utility,
    tokens: mcpTokens,
    onReleaseDue: () => budgetRelease.wake(),
    log: opts.log,
  });
  const github = new GithubService({
    db: opts.db,
    store: opts.store,
    projects,
    repo: sessionRepo,
    runner: opts.runner,
    runners,
    artifacts,
    inbox,
    exec,
    secrets: opts.secrets,
    home: opts.paths.home,
    git: gitBroker,
    knownValues: () => vault.knownValues(),
    ...opts.github,
    log: opts.log,
  });
  // The factory and issue triage share it, so both trust the same issue authors.
  const factoryGithub = opts.factory?.github ?? new GithubFactoryPort(github);
  const trustedAuthors = projectTrustedAuthors(projects, github, factoryGithub);
  const setup = new SetupService({
    exec,
    settings: opts.settings,
    // Tests that bring their own `exec` fake every CLI; the look-up goes through it too.
    locate: opts.locate ?? (opts.exec ? execLocate(opts.exec) : undefined),
    refreshPath: opts.refreshPath,
    userHome,
    // The providers' rows show the runner's detection (Foundation §4.3), which also refreshes
    // their model lists. Tests that fake every CLI with `exec` see no provider unless they
    // bring their own detection, and never wait for a runner.
    detectProviders:
      opts.detectProviders ??
      runnerProviderDetection(
        opts.runner,
        opts.exec ? { fallback: async () => [], waitMs: 0 } : {},
      ),
  });
  setupRef = setup;
  const claudeSdk = new ClaudeSdkService({ depsDir: opts.paths.deps, log: opts.log });
  const localStt = new LocalSttService({
    runtimeDir: join(opts.paths.deps, "whisper"),
    modelsDir: join(opts.paths.models, "whisper"),
    settings: opts.settings,
    ...opts.localStt,
    log: opts.log,
  });
  const automations = new AutomationService({
    db: opts.db,
    store: opts.store,
    settings: opts.settings,
    projects,
    sessions,
    repo: sessionRepo,
    inbox,
    orchestration: () => services.orchestration,
    github: factoryGithub,
    factoryTakes: (project, issue) => takes(services.factory.ctx, project, issue),
    home: opts.paths.home,
    ...opts.automations,
    log: opts.log,
  });
  const usage = new UsageService({
    db: opts.db,
    store: opts.store,
    settingsFile: join(opts.paths.home, "usage-settings.json"),
    billing: async () => (setup.lastStatus ? billingFromSetup(setup.lastStatus) : {}),
    videoConnections: () => videoEngines.list(),
    localConnection: (id) => connections.isLocal(id),
    defaultModel: (id) => defaultModelOf(opts.runner, id),
    pendingSpend: () => video.pendingSpend(),
    ...opts.usage,
    log: opts.log,
  });
  usageRef = usage;
  const budgetRelease = new BudgetRelease({
    repo: sessionRepo,
    outbox,
    projects,
    runner: opts.runner,
    runners,
    sessions,
    syncHeldSummaries: () => usage.syncHeldSummaries(),
    onWake: () => newestModel.onBudgetChanged(),
    releaseRoleStart: (session) => orchestration.roles.releaseHeldStart(session),
    releaseRoleReplacements: () => orchestration.roles.releaseHeldReplacements(),
    releaseAutomations: () => automations.releaseHeld(),
    heldVideoJobs: () => video.held(),
    log: opts.log,
  });
  const teamLimits = teamHoldsReader(opts.db, usage, connections);
  const budgetGate = (target: BudgetTarget) => [
    ...(target.team ? teamLimits(target.team, target) : []),
    ...usage.budgetGate(target),
  ];
  const waiting = new WaitingService({
    db: opts.db,
    repo: sessionRepo,
    projects,
    inbox,
    connections,
  });
  const waitingModels = new WaitingModels({
    connected: () => opts.runner.isConnected(),
    waiting: () => (sessions as SessionService).waitingForModel(),
    release: (session) => (sessions as SessionService).releaseHeldStart(session),
    syncNotices: () => waiting.syncOutageNotices(),
    wakeHeld: () => budgetRelease.wake(),
    log: opts.log,
  });
  opts.store.subscribe((events) => waitingModels.onEvents(events));
  const onHeldChanged = () => {
    usage.syncHeldSummaries();
    waitingModels.sync();
  };
  const onReleaseDue = () => {
    budgetRelease.wake();
    waitingModels.wake();
  };
  sessions.turnHooks.staleKey = (s) => connections.staleKey(s) || secretEnv.stale(s);
  connections.setBudgetGate(budgetGate);
  connections.setOnChanged(() => waitingModels.wake());
  launcher.setBudgetGate(budgetGate, onHeldChanged, usage);
  const enforced = () => usage.enforced();
  sessions.setBudgetGate(budgetGate, onHeldChanged, onReleaseDue, enforced);
  // Dismissing a budget's stop keeps it stopped (§8, F10b).
  inbox.setBudgetStops({ keep: (item) => usage.keepBudgetStop(item), enforced });
  const roleTemplates = new RoleTemplateCatalog(opts.paths.home, owner, projects);
  const teamModels = new SessionPlanningModels({
    db: opts.db,
    repo: sessionRepo,
    runner: opts.runner,
    sessions,
    routing,
    models,
    toolKindsRequired: () => toolKinds.rules().length > 0,
    prices: () => usage.settings().prices,
    connections: () => connections.list(),
    integrationAccess: (team, project) => teamGithubIssuesAccess(vault, project, team),
    canUseConnection: connections.teamConnectionAllowed.bind(connections),
    removeCheckout: (id) => worktreeCleanup.removeTeamCheckout(id),
  });
  const planning = new PlanningService({
    home: opts.paths.home,
    db: opts.db,
    store: opts.store,
    projects,
    inbox,
    github,
    log: opts.log,
    models: teamModels,
  });
  const teams = new TeamService({
    db: opts.db,
    store: opts.store,
    projects,
    inbox,
    log: opts.log,
    models: teamModels,
    starts: new TeamStarts({ db: opts.db, home: opts.paths.home, exec, vault }),
    availableModels: offeredModels(opts.runner, connections, models),
    limits: teamLimits,
    agentModels: () => routing.list("agent"),
    catalog: new TeamCatalog(opts.paths.home, projects, roleTemplates, () => connections.list()),
    release: onReleaseDue,
  });
  const orchestration = new OrchestrationService({
    knownValues: () => vault.knownValues(),
    db: opts.db,
    store: opts.store,
    repo: sessionRepo,
    sessions,
    projects,
    inbox,
    settings: opts.settings,
    runner: opts.runner,
    artifacts,
    github: opts.orchestration?.github ?? new GithubServicePort(github),
    trustedAuthors,
    automation: opts.orchestration?.automation ?? automations,
    timezone: () => usage.timezone(),
    // The factory is created below; a role's fallback and the digest ask it when needed.
    readyProviders: async () =>
      (await factory.providerChoices()).flatMap((c) => (c.runnable ? [c.id] : [])),
    // The model a new role session gets there: its own setting, else the provider's default.
    modelAllowed: (provider, role) => {
      const own = opts.settings.get().providers[role];
      const model = own.provider === provider ? own.model : null;
      return models.refusal({ provider, model }, "code-agent") === null;
    },
    factoryLoop: (projectId) => factory.loopSummary(projectId),
    planningRuns: (projectId) => planning.summary(projectId),
    teamRuns: (projectId) => teams.summary(projectId),
    lessons: (projectId) => lessonsReady(factory.ctx, projectId),
    options: opts.orchestration,
    log: opts.log,
  });
  passOnPlanningNews(opts.store, orchestration, opts.log);
  const providerHistory = new ProviderHistoryService({ db: opts.db, runner: opts.runner, runners });
  const worktreeCleanup = new WorktreeCleanup({
    repo: sessionRepo,
    projects,
    runner: opts.runner,
    runners,
    store: opts.store,
    settings: () => opts.settings.get(),
    stopSession: (id) => (sessions as SessionService).stop(id),
    sandboxes,
    inbox,
    isWorktreeHeld: (path) => factory.data.holdsWorktree(path),
    ...opts.worktreeCleanup,
    log: opts.log,
  });
  const factory = new FactoryService({
    db: opts.db,
    store: opts.store,
    projects,
    repo: sessionRepo,
    sessions,
    runner: opts.runner,
    usage,
    inbox,
    notify: (draft, wake) => orchestration.notify(draft, wake),
    settings: opts.settings,
    memory: orchestration.memory,
    exec,
    runCheck: checksLoop.runCheck,
    worktreeAt: worktreeReader({ runner: opts.runner, runners }),
    github: factoryGithub,
    complete: (job, system, prompt, projectId) => utility.complete(job, system, prompt, projectId),
    archiveSession: (id) => worktreeCleanup.archive(id),
    options: opts.factory,
    log: opts.log,
  });
  const sandboxed = (s: Session) =>
    projects.list({ includeArchived: true }).some((p) => p.id === s.projectId && p.sandboxAgents);
  const videoSession = (id: string) => sessionRepo.find(id)?.session;
  const workspaceForSession = (session: Session) =>
    workspaceFsFor({ runner: opts.runner, runners, home: opts.paths.home }, session);
  const video = new VideoService({
    file: join(opts.paths.home, "video-jobs.json"),
    registry: videoEngines,
    routing: (id) => {
      const settings = opts.settings.get().videoGeneration;
      return (id && settings.projects[id]) || settings;
    },
    session: videoSession,
    projectAvailable: (id) =>
      !id || projects.list().some((project) => project.id === id && !project.archivedAt),
    refusal: (engine) => models.mediaRefusal(engine),
    gate: budgetGate,
    prices: () => usage.settings().prices,
    ...videoDelivery({
      db: opts.db,
      store: opts.store,
      inbox,
      artifacts,
      session: videoSession,
      workspace: workspaceForSession,
      wake: (draft) => {
        orchestration.notify(draft);
      },
    }),
    heldChanged: onHeldChanged,
    log: opts.log,
  });
  usage.setReleaseHook({
    onReleaseDue: () => {
      onReleaseDue();
      orchestration.releaseBudgetWakes();
      video.wake(true);
      for (const { session, meta } of sessionRepo.queuedWithMeta()) {
        if (session.projectId && meta?.pending?.factoryOwned) factory.soon(session.projectId);
      }
      for (const op of outbox.listAll()) {
        if (op.from !== "factory" || !op.input.factoryIntent) continue;
        const projectId = sessionRepo.find(op.sessionId)?.session.projectId;
        if (projectId) factory.soon(projectId);
      }
    },
    heldByBudget: () => budgetRelease.heldByBudget(),
  });
  runnable = (provider) => factory.providerReady(provider);
  const unwatchedApprovals = new UnwatchedApprovals({
    store: opts.store,
    repo: sessionRepo,
    projects,
    inbox,
    respond: (id, req) => (sessions as SessionService).respond(id, req),
    ...opts.unwatchedApprovals,
    log: opts.log,
  });
  const telegram = new TelegramApprovals({
    file: join(opts.paths.home, "telegram-approvals.json"),
    api: opts.telegramApi ?? telegramApi(),
    token: () => opts.secrets.get("telegram.botToken"),
    openItems: () => inbox.list({ kinds: ["budget_stop", "planning_approval"] }),
    find: (id) => inbox.find(id),
    offer: (item) =>
      approvalOffer(item, {
        planningRun: (id) => {
          try {
            return planning.get(id);
          } catch (error) {
            if (error instanceof ServiceError && error.code === "planning_run_not_found")
              return undefined;
            throw error;
          }
        },
        decidePlanning: (id, decision) => {
          planning.approve(id, decision);
        },
        decideBudget: (item, decision) => {
          usage.answerBudgetStop(item, decision);
        },
      }),
  });
  const services: AppServices = {
    sandboxed,
    db: opts.db,
    store: opts.store,
    settings: opts.settings,
    paths: opts.paths,
    runner: opts.runner,
    runners,
    toolKinds,
    sandboxes,
    secrets: opts.secrets,
    vault,
    connections,
    models,
    newestModel,
    utility,
    projects,
    redetector,
    sessionRepo,
    sessions,
    queue,
    lifecycle,
    recovery: new SessionRecovery({
      repo: sessionRepo,
      sessions,
      launcher,
      outbox,
      runner: opts.runner,
      runners,
      onReleaseDue: () => budgetRelease.wake(),
      sweepVendorHistory: (runner, skip) => providerHistory.sweep(runner, skip),
      log: opts.log,
    }),
    inbox,
    inboxSettler: new RunFailedSettler({
      store: opts.store,
      repo: sessionRepo,
      inbox,
      factoryItems: (projectId) => factory.data.items(projectId),
      log: opts.log,
    }),
    triageSettler: new TriageSettler({
      store: opts.store,
      inbox,
      issue: (projectId, number) => github.data.issue(projectId, number),
      log: opts.log,
    }),
    artifacts,
    browser: new BrowserService({
      runner: opts.runner,
      runners,
      repo: sessionRepo,
      settings: () => opts.settings.get(),
      log: opts.log,
    }),
    updates: createUpdates(opts),
    cliUpdates: createCliUpdates(opts, runners),
    video,
    telegram,
    images: new ImageService({
      registry: imageEngines,
      mediaRefusal: (engine) => models.mediaRefusal(engine),
      settings: opts.settings,
      artifacts,
      repo: sessionRepo,
      usageFile: join(opts.paths.home, "image-usage.json"),
      onUsageReset: (reset) =>
        reportFileReset(reset, FILE_RESET_NOTICES.imageUsage, { store: opts.store, log: opts.log }),
      generatedDir: join(opts.paths.home, "generated"),
      remoteWorkspace: (session) => remoteWorkspaceFs({ runner: opts.runner, runners }, session),
      localWorkspace: workspaceForSession,
      budgetGate,
      recordUsage: imageLedger(opts.store),
      sandboxed,
      log: opts.log,
    }),
    voice: new VoiceService({
      secrets: opts.secrets,
      settings: opts.settings,
      local: localStt,
      mediaRefusal: (engine, model) => models.mediaRefusal(engine, model),
      ...opts.voice,
    }),
    localStt,
    setup,
    claudeSdk,
    usage,
    budgetRelease,
    waiting,
    waitingModels,
    factory,
    worktreeCleanup,
    unwatchedApprovals,
    generatedImages: new GeneratedImages({
      sandboxed,
      db: opts.db,
      store: opts.store,
      repo: sessionRepo,
      artifacts,
      runner: opts.runner,
      runners,
      log: opts.log,
    }),
    prFeedback: new PrFeedbackService({
      store: opts.store,
      repo: sessionRepo,
      settings: () => opts.settings.get(),
      send: (id, input) => sessions.send(id, { input, whenBusy: "queue" }, "agent-rishi"),
      trustedAuthors,
      log: opts.log,
    }),
    providerHistory,
    checksLoop,
    autoRetry: new AutoRetry({
      db: opts.db,
      store: opts.store,
      repo: sessionRepo,
      inbox,
      settings: () => opts.settings.get(),
      send: (id, input) => sessions.send(id, { input, whenBusy: "queue" }, "agent-rishi"),
      retry: async (id, input, turnId) => {
        if (usage.enforced()) await sessions.retryContinuation(id, input, turnId);
        else await sessions.send(id, { input, whenBusy: "queue" }, "agent-rishi");
      },
      ...opts.autoRetry,
      log: opts.log,
    }),
    configFiles: new ConfigFiles({
      projects,
      home: userHome,
      backupDir: join(opts.paths.backups, "files"),
    }),
    agentConfig: new AgentConfigService({
      home: userHome,
      projects,
      repo: sessionRepo,
      backupDir: join(opts.paths.backups, "agent-config"),
      disabledHooksFile: opts.paths.disabledHooks,
      // The proxy the session's own runner gave its agent; MCP tests stay on the home runner.
      mcpProxyUrl: (sessionId) => runners.forSession(sessionId).mcpProxyUrl(),
      runner: opts.runner,
      reportedCommands: (sessionId) => reportedCommands(opts.db, sessionId),
      isRemote: (sessionId) => isRemoteRunner(runners.forSession(sessionId)),
    }),
    github,
    orchestration,
    automations,
    roleTemplates,
    teams,
    planning,
    executionTargets,
    remoteTargets: opts.remoteTargets,
    userHome,
    questions,
    mcpTokens,
    workbench: new WorkbenchService({
      db: opts.db,
      repo: sessionRepo,
      runner: opts.runner,
      runners,
      projects,
      git: gitBroker,
    }),
    tools: undefined as unknown as ToolRegistry,
    workspaceFs: workspaceForSession,
  };
  services.tools = new ToolRegistry(allTools, services, opts.log);
  return services;
}
