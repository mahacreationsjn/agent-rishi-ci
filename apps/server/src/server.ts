import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  AGENT_RISHI_VERSION,
  HOME_RUNNER_ID,
  type InboxItem,
  type ServerLock,
  TerminalQuery,
} from "@agent-rishi/contracts";
import { guardUpgrades, ImageEngineRegistry } from "@agent-rishi/providers";
import { createAdaptorServer, upgradeWebSocket } from "@hono/node-server";
import { Hono } from "hono";
import { WebSocketServer } from "ws";
import { contentSecurityPolicy } from "./content-security";
import { openDatabase } from "./db/client";
import { dbBackupDir, prepareDatabase, startDbBackups } from "./db/safety";
import { EventStore } from "./events/store";
import { SandboxDiskWatch } from "./execution/disk-watch";
import { DockerBackend } from "./execution/docker/backend";
import { RemoteTargets } from "./execution/remote-targets";
import { SandboxService } from "./execution/sandboxes";
import { targetAdapters } from "./execution/target-adapters";
import { writeJsonFile } from "./json-file";
import { administratorsProfile } from "./managed-profile";
import { createMcpHandler } from "./mcp/endpoint";
import { NetworkAccess } from "./network/access";
import { limitBodies } from "./network/body-limits";
import { HttpListener } from "./network/listener";
import { LocalSessions } from "./network/local-sessions";
import { RemoteAccessStore } from "./network/store";
import { ensureHome } from "./paths";
import { BROWSER_LOOPBACK_ONLY_PATHS, mountBrowserSockets } from "./realtime/browser-routes";
import { WsHub } from "./realtime/hub";
import { TerminalBridge } from "./realtime/terminals";
import { createApi } from "./routes/api";
import { findWebDir, mountWeb } from "./routes/static";
import type { RunnerClient } from "./runner/client";
import { RunnerHub } from "./runner/hub";
import { defaultRunnerLaunch } from "./runner/launcher";
import { loopbackOrigins, securityMiddleware } from "./security";
import type { RunningServer, StartServerOptions } from "./server-options";
import { ConnectionLists } from "./services/connections/connection-lists";
import { type AppServices, createServices } from "./services/container";
import { safely } from "./services/errors";
import { runTool } from "./services/exec";
import { FILE_RESET_NOTICES, reportFileReset } from "./services/file-reset-notice";
import { gitIdentity } from "./services/git-identity";
import { expireGithubComments } from "./services/integrations/github-comment";
import { ensureLocalOwner } from "./services/owner";
import { StartupHealthService } from "./services/projects/startup-health";
import { SearchBackfill } from "./services/search/backfill";
import { createSecretStore, MemorySecretStore } from "./services/secrets";
import { sessionWorkdir } from "./services/sessions/workdir";
import { hideOwnSecret } from "./services/vault/own-secrets";
import { VaultService } from "./services/vault/vault-service";
import { SettingsStore } from "./settings-store";

/**
 * Start the Agent Rishi server (§4.1). This is the only entry point; it imports nothing
 * platform-specific so a desktop shell can host it later (§17).
 */
export async function startServer(opts: StartServerOptions): Promise<RunningServer> {
  let hide = (text: string) => text;
  const log = (message: string) => opts.log?.(hide(message));
  const paths = ensureHome(opts.dataDir);
  // The lock is removed on a clean stop, so finding one means the last run ended unexpectedly.
  const uncleanShutdown = existsSync(paths.serverLock);
  const backups = dbBackupDir(paths.home);
  await prepareDatabase({
    file: paths.db,
    backupDir: backups,
    version: AGENT_RISHI_VERSION,
    uncleanShutdown,
    log,
  });
  const database = openDatabase(paths.db, opts.migrationsDir);
  const owner = ensureLocalOwner(database.db);
  const store = new EventStore(database.db);
  const settings = new SettingsStore(paths.settings);
  if (settings.reset) reportFileReset(settings.reset, FILE_RESET_NOTICES.settings, { store, log });
  const startedAt = Date.now();
  let port = opts.port;
  let runner: RunnerClient | undefined;
  let closing: Promise<void> | undefined;
  let servicesRef: AppServices | undefined;

  // Runners call back into the terminal and browser bridges and session recovery, which exist
  // once the services and routes below are made; nothing connects before `add` at the end.
  const runners = new RunnerHub({
    db: database.db,
    store,
    mcpUpstreamUrl: () => `http://127.0.0.1:${port}/mcp`,
    // Sandboxed runners reach the same MCP handler over their link (`/mcp` stays loopback).
    mcpLink: (request, mcpOpts) => mcp(request, mcpOpts),
    artifactsDir: paths.artifacts,
    revive: (record) => remoteTargets.revive(record),
    onStatus: () => {
      hub.broadcastRunner(runners.status());
      const home = runners.home();
      servicesRef?.newestModel.onProvidersUpdated(home.providers(), {
        targetKey: "local",
        ready: home.isConnected(),
      });
    },
    onStream: (stream) => {
      if (stream.kind === "pty.output") terminals.onStream(stream);
      else browserBridge.onStream(stream);
    },
    onReady: (runnerId) => {
      // The owner's tool kinds (§7), for the sessions it may still be running.
      const port = runners.forRunnerId(runnerId);
      void services.toolKinds.refresh(port);
      services.checksLoop.onRunnerReady();
      services.newestModel.onProvidersUpdated(port.providers(), {
        targetKey: port.remote ? runnerId : "local",
        ready: port.isConnected(),
      });
      void (async () => {
        await startupHealth.checkRunner(runnerId, port);
        await services.recovery.onRunnerReady(runnerId);
        startupHealth.publishSummary(runnerId, services.recovery.lastSummary(runnerId));
      })();
    },
    requestTimeoutFloorMs: opts.runnerRequestTimeoutFloorMs,
    log,
  });
  const runnerStatus = () => runners.status();
  const hub = new WsHub(store, database.db, runnerStatus, {
    flushMs: opts.realtimeFlushMs,
    updateStatus: () => services.updates.snapshot(),
    artifacts: { artifactForPath: (path) => services.artifacts.artifactForPath(path) },
    log,
  });
  const secrets =
    opts.secrets === "memory"
      ? new MemorySecretStore()
      : (opts.secrets ?? (await createSecretStore(log)));
  // A store the caller chose (tests, dev) may hold the Vault's key in memory; the OS keychain's
  // in-memory fallback may not, since the key would be gone after a restart (§3.2).
  const vault = new VaultService({
    db: database.db,
    keys: secrets,
    owner,
    allowMemoryKey: opts.secrets !== undefined,
    log,
  });
  await vault.open();
  hideOwnSecret(opts.token);
  store.setRedactor(vault.redactor());
  hide = (text) => vault.hide(text);
  const builtin = opts.builtinProviders ?? process.env.AGENT_RISHI_BUILTIN_PROVIDERS !== "0";
  const exec = opts.exec ?? runTool;
  const adapters = targetAdapters(paths.home, exec, opts.executionBackends);
  const remoteTargets = new RemoteTargets({
    db: database.db,
    hub: runners,
    adapters,
    exec,
    fake: opts.enableFakeProvider === true,
    connectTimeoutMs: opts.sandboxConnectTimeoutMs,
    log,
  });
  const docker =
    opts.executionBackends?.docker ??
    new DockerBackend({ home: paths.home, exec, gitIdentity: () => gitIdentity(exec), log });
  const sandboxes = new SandboxService({
    remote: remoteTargets,
    db: database.db,
    hub: runners,
    docker,
    // Sandboxes run only providers that need no credentials yet: Fake, when the server has it.
    fake: opts.enableFakeProvider === true,
    connectTimeoutMs: opts.sandboxConnectTimeoutMs,
    log,
  });
  const services = createServices({
    db: database.db,
    store,
    settings,
    paths,
    runner: runners.home(),
    runners,
    sandboxes,
    remoteTargets,
    targetAdapters: adapters,
    secrets,
    vault,
    connections: opts.connections,
    exec: opts.exec,
    locate: opts.locate,
    detectProviders: opts.detectProviders,
    refreshPath: opts.refreshPath,
    utility: opts.utility,
    userHome: opts.userHome,
    projectsDir: opts.projectsDir,
    askUserWaitMs: opts.askUserWaitMs,
    imageEngines: opts.imageEngines ?? (builtin ? undefined : new ImageEngineRegistry([])),
    videoEngines: opts.videoEngines,
    telegramApi: opts.telegramApi,
    voice: opts.voice,
    localStt: opts.localStt,
    orchestration: opts.orchestration,
    github: opts.github,
    automations: opts.automations,
    managedModelProfile: opts.managedModelProfile ?? administratorsProfile(),
    factory: opts.factory,
    selfUpdate: opts.selfUpdate,
    updates: opts.updates,
    worktreeCleanup: opts.worktreeCleanup,
    autoRetry: opts.autoRetry,
    usage: opts.usage,
    gitBroker: opts.gitBroker,
    log,
  });
  servicesRef = services;
  const startupHealth = new StartupHealthService({
    db: database.db,
    store,
    projects: services.projects,
    home: paths.home,
    uncleanShutdown,
    log,
  });
  services.sessions.setRepoDamagedCheck((projectId, port) =>
    startupHealth.checkRepoDamaged(projectId, port),
  );
  // Find out early whether `generate_image` can be offered to agents.
  void services.images.refresh();
  services.lifecycle.start();
  services.orchestration.start();
  services.github.start({ sync: opts.github?.sync ?? process.env.AGENT_RISHI_GITHUB_SYNC !== "0" });
  // A folder may have gained a git checkout or a GitHub remote while Agent Rishi was away.
  services.redetector.start();
  services.folderSync.setProjectBusy((id) => services.redetector.isChecking(id));
  services.github.sync.setOnSynced((id) => services.folderSync.onRegularSync(id));
  services.folderSync.start();
  services.usage.start();
  services.video.start();
  const videoWakes = new Set(["settings.updated", "project.updated"]);
  const stopVideoWakes = services.store.subscribe((batch) => {
    if (batch.some((event) => videoWakes.has(event.type))) services.video.wake();
  });
  services.automations.start();
  services.budgetRelease.wake();
  services.waitingModels.start();
  services.factory.start();
  services.planning.start();
  services.telegram.start();
  services.teams.start();
  const expireComments = () => safely("github comments", log, () => expireGithubComments(services));
  expireComments();
  const integrationExpiry = setInterval(expireComments, 30_000).unref();
  services.worktreeCleanup.start();
  services.unwatchedApprovals.start();
  // Also shows the images of tool calls stored while the server stopped mid-copy.
  void services.generatedImages.start();
  services.prFeedback.start();
  services.autoRetry.start();
  services.checksLoop.start();
  // Settles failed runs whose work moved on, including those left from before a restart.
  services.inboxSettler.start();
  // Resolves triage decisions whose issue closed, including those left from before.
  services.triageSettler.start();
  const stopUpdateEvents = services.updates.onChange((status) => hub.broadcastUpdate(status));
  services.updates.start();
  const stopCliUpdateEvents = services.cliUpdates.onChange((status) =>
    hub.broadcastCliUpdates(status),
  );
  services.cliUpdates.start();
  const connectionLists = new ConnectionLists({ connections: services.connections, log });
  connectionLists.start();

  let baseOrigins = new Set<string>();
  const app = new Hono();
  const wss = new WebSocketServer({ noServer: true });
  // The HTTP server never listens itself: `HttpListener` hands it connections, so network
  // access can move between 127.0.0.1 and 0.0.0.0 without touching open connections.
  const httpServer = createAdaptorServer({ fetch: app.fetch, websocket: { server: wss } });
  guardUpgrades(httpServer as import("node:http").Server);
  const listener = new HttpListener(httpServer as import("node:http").Server);
  const network = new NetworkAccess({
    store: new RemoteAccessStore(paths.remoteAccess, Date.now, (reset) =>
      reportFileReset(reset, FILE_RESET_NOTICES.remoteAccess, { store, log }),
    ),
    listener,
    interfaces: opts.networkInterfaces,
    securityLogFile: paths.remoteAccessLog,
    log,
  });
  const sessionCookie = () => `agent_rishi_session_${port}`;
  const browsers = new LocalSessions(paths.browserSessions, opts.token, () => port);
  const allowedOrigins = () => {
    const own = [...network.ownHosts()].map((h) => `http://${h}:${port}`);
    return own.length === 0 ? baseOrigins : new Set([...baseOrigins, ...own]);
  };
  // First, so the "locked" and "forbidden" answers carry the policy too.
  app.use("*", contentSecurityPolicy());
  app.use(
    "*",
    securityMiddleware({
      token: opts.token,
      browsers,
      allowedOrigins,
      // `/mcp` authenticates agents with per-session tokens instead of the install token.
      publicPaths: new Set(["/api/health", "/mcp"]),
      // Agents and the desktop app only: never reachable from another device.
      loopbackOnlyPaths: new Set(["/mcp", ...BROWSER_LOOPBACK_ONLY_PATHS]),
      remote: {
        enabled: () => network.enabled,
        ownHosts: () => network.ownHosts(),
        trustedOrigins: () => network.store.trustedOrigins,
        port: () => port,
        sessionCookieName: sessionCookie,
        sessions: network.store,
      },
      sockets: network.sockets,
      onLaunched: () => rmSync(join(paths.home, "launch.html"), { force: true }),
    }),
  );
  limitBodies(app);
  const unwatchBrowsers = store.subscribe((events) => services.browser.onEvents(events));
  const api = createApi({
    services,
    runnerStatus,
    startedAt,
    network: { network, sessionCookie, browsers, token: opts.token },
    log,
    shutdown: ({ stopRunner }) => {
      opts.onShutdownStart?.();
      setTimeout(() => {
        void close({ stopRunner })
          .catch((error: unknown) => {
            log(`server shutdown failed: ${String(error)}`);
            return 1;
          })
          .then((exitCode) => opts.onShutdownRequest?.(exitCode ?? 0));
      }, 50);
    },
  });
  app.route("/api", api);
  const mcp = createMcpHandler({ tokens: services.mcpTokens, registry: services.tools, log });
  app.all("/mcp", (c) => mcp(c.req.raw));
  app.get(
    "/ws",
    upgradeWebSocket(() => hub.handlers()),
  );
  const terminals = new TerminalBridge({
    runner: services.runner,
    runners,
    cwdFor: (sessionId) => {
      const session = sessionId ? services.sessionRepo.find(sessionId)?.session : undefined;
      return session ? sessionWorkdir(session) : paths.home;
    },
    log,
  });
  const stopTerminalEvents = store.subscribe((events) => terminals.onEvents(events));
  app.get("/ws/pty", async (c, next) => {
    const query = TerminalQuery.safeParse(c.req.query());
    if (!query.success)
      return c.json({ error: { code: "bad_request", message: "Invalid terminal query" } }, 400);
    return upgradeWebSocket(() => terminals.handlers(query.data))(c, next);
  });
  const browserBridge = mountBrowserSockets(app, services, log);
  mountWeb(app, findWebDir(opts.webDir));

  if (network.store.enabled && !network.store.passwordSet) {
    log("network access is on but no password is set: listening on 127.0.0.1 only");
  }
  port = await listener.listen(opts.port, network.desiredHost());
  baseOrigins = new Set([...loopbackOrigins(port), ...(opts.allowedOrigins ?? [])]);
  const url = `http://127.0.0.1:${port}`;
  const lock: ServerLock = {
    pid: process.pid,
    port,
    version: AGENT_RISHI_VERSION,
    startedAt: new Date(startedAt).toISOString(),
  };
  writeJsonFile(paths.serverLock, lock);
  log(`server listening on ${url}`);
  // Index transcript items the search index hasn't seen yet, a batch at a time (§6).
  const searchBackfill = new SearchBackfill(database.db, { log });
  searchBackfill.start();
  const dailyBackups = startDbBackups(database.client, backups, AGENT_RISHI_VERSION, log);
  if (network.enabled) {
    log(
      `network access on: ${network
        .addresses()
        .map((a) => `${a.label} ${a.url}`)
        .join(", ")}`,
    );
  }

  if (opts.checkSetupOnStart !== false) {
    // Re-check tools silently on every launch (§14 step 6); results are cached.
    services.setup
      .status({ refresh: true })
      .catch((error: unknown) => log(`setup: ${String(error)}`));
  }

  if (opts.runner !== false) {
    const args = [
      ...(opts.enableFakeProvider ? ["--fake"] : []),
      ...(builtin ? [] : ["--no-builtin"]),
      ...(opts.openCodeExecutable ? ["--opencode", opts.openCodeExecutable] : []),
    ];
    const launch = opts.runner ?? defaultRunnerLaunch(args) ?? null;
    runner = runners.add({
      id: HOME_RUNNER_ID,
      backend: "local",
      home: true,
      dir: paths.home,
      lockFile: paths.runnerLock,
      launch,
      startTimeouts: opts.runnerStartTimeouts,
    });
    const started = runner.start();
    if (opts.waitForRunner) await started;
    else started.catch((error: unknown) => log(`runner: ${String(error)}`));
  }

  // Sessions in containers and targets from before this start continue there, through new links.
  void sandboxes.reattach();
  const raise = (item: InboxItem) => void services.inbox.put(item);
  const diskWatch = new SandboxDiskWatch({ db: database.db, backend: docker, raise, log }).start();

  async function close(closeOpts: { stopRunner?: boolean } = {}): Promise<void> {
    closing ??= (async () => {
      clearInterval(integrationExpiry);
      connectionLists.stop();
      unwatchBrowsers();
      services.lifecycle.stop();
      services.orchestration.stop();
      services.github.stop();
      // Its git checks run in project folders: waited for below, before the database closes.
      const redetectorStopped = services.redetector.stop();
      const folderSyncStopped = services.folderSync.stop();
      stopVideoWakes();
      services.waitingModels.stop();
      await Promise.all([services.video.stop(), services.telegram.stop()]);
      services.usage.stop();
      services.automations.stop();
      services.factory.stop();
      await Promise.all([services.planning.stop(), services.teams.stop()]);
      services.worktreeCleanup.stop();
      services.unwatchedApprovals.stop();
      services.generatedImages.stop();
      services.prFeedback.stop();
      services.autoRetry.stop();
      services.checksLoop.stop();
      services.inboxSettler.stop();
      services.triageSettler.stop();
      services.updates.stop();
      services.cliUpdates.stop();
      await searchBackfill.stop();
      await services.localStt.stop();
      await Promise.all([redetectorStopped, folderSyncStopped]);
      stopUpdateEvents();
      stopCliUpdateEvents();
      stopTerminalEvents();
      remoteTargets.close();
      await diskWatch.stop();
      await runners.close({ stopHome: closeOpts.stopRunner });
      hub.close();
      wss.close();
      await listener.close();
      if ("closeAllConnections" in httpServer) httpServer.closeAllConnections();
      await dailyBackups.stop();
      database.close();
      rmSync(paths.serverLock, { force: true });
    })();
    return closing;
  }

  return {
    port,
    url,
    launchUrl: `${url}/?token=${opts.token}`,
    paths,
    store,
    database,
    owner,
    services,
    runner,
    runners,
    network,
    close,
  };
}

/** Type of the HTTP API for the Hono RPC client (`hc<AppType>(baseUrl + "/api")`). */
export type AppType = ReturnType<typeof createApi>;
