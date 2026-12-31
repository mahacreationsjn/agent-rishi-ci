import {
  type ActivitySummary,
  AGENT_RISHI_VERSION,
  changeToolKinds,
  type HealthResponse,
  type Session,
  SessionSnapshotQuery,
  type SettingsPatch,
  type Snapshot,
  summarizeActivity,
  ToolKindChange,
  ToolKindChangeError,
  ToolKindRules,
} from "@agent-rishi/contracts";
import { isProofNonce, serverProof } from "@agent-rishi/providers";
import { inArray } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { rowToAutomation } from "../db/rows";
import { automations, sessions } from "../db/schema";
import { isRemoteRequest } from "../security";
import type { AppServices } from "../services/container";
import { badRequest, ServiceError } from "../services/errors";
import { archivedSessionCounts, snapshotSessions } from "../services/sessions/archived";
import { sessionSnapshot } from "../services/sessions/snapshot";
import { agentConfigRoutes, sessionAgentConfigRoutes } from "./agent-config";
import { approvalChannelRoutes } from "./approval-channels";
import { automationRoutes, projectAutomationRoutes } from "./automations";
import { browserRoutes, sessionBrowserRoutes } from "./browser";
import { connectionRoutes } from "./connections";
import { executionRoutes } from "./execution";
import { factoryRoutes, projectFactoryRoutes } from "./factory";
import { projectFolderSyncRoutes } from "./folder-sync";
import { githubRoutes, projectGithubRoutes, prRoutes, sessionGithubRoutes } from "./github";
import { imageRoutes } from "./images";
import { inboxRoutes } from "./inbox";
import { memoryRoutes } from "./memories";
import { modelRoutes } from "./models";
import { authRoutes, type NetworkRouteContext, networkRoutes } from "./network";
import { conflictRoutes, orchestrationRoutes } from "./orchestration";
import { planningRoutes, projectPlanningRoutes } from "./planning";
import { projectRoutes } from "./projects";
import { remoteImageRoutes } from "./remote-image";
import { roleTemplateRoutes } from "./role-templates";
import { searchRoutes } from "./search";
import { sessionFileRoutes } from "./session-files";
import { sessionRoutes } from "./sessions";
import { artifactRoutes, fileRoutes, providerRoutes, secretRoutes, setupRoutes } from "./system";
import { projectTeamRoutes, teamRoutes } from "./teams";
import { updateRoutes } from "./updates";
import { usageRoutes } from "./usage";
import { errorResponse, queryOf } from "./validate";
import { vaultRoutes } from "./vault";
import { videoRoutes } from "./videos";
import { speechRoutes, voiceRoutes } from "./voice";
import { utilityRoutes, workbenchRoutes } from "./workbench";

export interface ApiContext {
  services: AppServices;
  /** The home runner's connection and every runner (`RunnerHub.status`). */
  runnerStatus: () => Pick<Snapshot, "runner" | "runners">;
  startedAt: number;
  /** Stop the server (and optionally the runner) after the response is sent. */
  shutdown: (opts: { stopRunner: boolean }) => void;
  /** Network access (§15.1). */
  network: NetworkRouteContext;
  log?: (message: string) => void;
}

/**
 * HTTP API mounted at `/api`. Routes are chained so `AppType` carries their types for the
 * Hono RPC client used by the web app. Request and response shapes live in
 * `@agent-rishi/contracts` (`api.ts`).
 */
export function createApi(ctx: ApiContext) {
  const s = ctx.services;
  return (
    new Hono()
      .onError((error, c) => errorResponse(error, c, ctx.log))
      .get("/health", (c) => {
        const nonce = c.req.query("nonce") ?? "";
        const { token, network } = ctx.network;
        const body: HealthResponse = {
          ...(isProofNonce(nonce) && !isRemoteRequest(c)
            ? { proof: serverProof(token, network.port, nonce) }
            : {}),
          ok: true,
          name: "agent-rishi",
          version: AGENT_RISHI_VERSION,
          uptimeSec: (Date.now() - ctx.startedAt) / 1000,
        };
        return c.json(body);
      })
      .get("/snapshot", (c) => c.json(buildSnapshot(ctx)))
      .get("/activity", (c) => c.json(buildActivity(s)))
      .get("/waiting", queryOf(z.object({ projectId: z.string().min(1).optional() })), (c) =>
        c.json(s.waiting.snapshot(c.req.valid("query").projectId)),
      )
      // A session's transcript: whole, or its latest root turns a page at a time (`?turns=`).
      .get("/sessions/:id/snapshot", queryOf(SessionSnapshotQuery), (c) =>
        c.json(sessionSnapshot(s, c.req.param("id"), c.req.valid("query"))),
      )
      .route("/projects", projectRoutes(s))
      .route("/projects", projectFolderSyncRoutes(s))
      .route("/execution", executionRoutes(s))
      .route("/projects", projectGithubRoutes(s))
      .route("/projects", projectFactoryRoutes(s))
      .route("/factory", factoryRoutes(s))
      .route("/prs", prRoutes(s))
      .route("/github", githubRoutes(s))
      .route("/sessions", sessionGithubRoutes(s))
      .route("/sessions", sessionRoutes(s, ctx.network.token))
      .route("/sessions", workbenchRoutes(s))
      .route("/sessions", sessionBrowserRoutes(s))
      .route("/browser", browserRoutes(s))
      .route("/images", imageRoutes(s))
      .route("/approval-channels", approvalChannelRoutes(s))
      .route("/videos", videoRoutes(s))
      .route("/agent-config", agentConfigRoutes(s))
      .route("/voice", voiceRoutes(s))
      .route("/", speechRoutes(s))
      .route("/sessions", sessionAgentConfigRoutes(s))
      .route("/sessions", sessionFileRoutes(s))
      .route("/utility", utilityRoutes(s))
      .route("/inbox", inboxRoutes(s))
      .route("/orchestration", orchestrationRoutes(s))
      .route("/conflicts", conflictRoutes(s))
      .route("/automations", automationRoutes(s))
      .route("/projects", projectAutomationRoutes(s))
      .route("/usage", usageRoutes(s))
      .route("/search", searchRoutes(s))
      .route("/setup", setupRoutes(s))
      .route("/providers", providerRoutes(s))
      .route("/updates", updateRoutes(s))
      .route("/artifacts", artifactRoutes(s))
      .route("/remote-image", remoteImageRoutes())
      .route("/secrets", secretRoutes(s))
      .route("/vault", vaultRoutes(s))
      .route("/connections", connectionRoutes(s))
      .route("/models", modelRoutes(s))
      .route("/memories", memoryRoutes(s))
      .route("/role-templates", roleTemplateRoutes(s))
      .route("/projects", projectPlanningRoutes(s))
      .route("/teams", planningRoutes(s))
      .route("/teams", teamRoutes(s))
      .route("/projects", projectTeamRoutes(s))
      .route("/network", networkRoutes(ctx.network))
      .route("/auth", authRoutes(ctx.network))
      .route("/", fileRoutes(s))
      .get("/settings", (c) => c.json(s.settings.get()))
      .patch("/settings", async (c) => {
        const patch = (await c.req.json().catch(() => undefined)) as SettingsPatch | undefined;
        if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
          throw badRequest("Expected a JSON object");
        }
        const before = s.settings.get().providers;
        let settings: ReturnType<typeof s.settings.update>;
        // A role or utility model the profile doesn't allow is refused (`docs/foundation.md` §5).
        s.models.assertSettingsPatch(s.settings.get(), patch);
        // The owner's tool kinds (§7) are read loosely from the file: a change is held to the
        // schema here, so a bad entry can't quietly drop a declared tool.
        assertPolicyPatch(patch);
        try {
          settings = s.settings.update(patch);
        } catch (error) {
          return c.json({ error: { code: "invalid_settings", message: String(error) } }, 400);
        }
        s.store.append([{ type: "settings.updated", sessionId: null, payload: { settings } }]);
        if (patch.imageGeneration) s.images.invalidate();
        // Enabling Newest on a role establishes its baseline silently (#156).
        if (patch.providers) s.newestModel.onSettingsChanged(before, settings.providers);
        // A role moved to another provider gets a fresh session there (§8.1). Stopping the old
        // one can take the runner a while, so the response doesn't wait for it; failures are
        // logged by the role sessions.
        if (patch.providers) void s.orchestration.roles.applyProviderSettings(before);
        // New tool kinds reach the sessions running now from their next tool call.
        if ((patch as { policy?: unknown }).policy !== undefined) void s.toolKinds.changed();
        return c.json(settings);
      })
      // One change to the owner's tool kinds (§7), made to the list as it is stored.
      .post("/settings/tool-kinds", async (c) => {
        const parsed = ToolKindChange.safeParse(await c.req.json().catch(() => undefined));
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          throw new ServiceError(
            400,
            "invalid_tool_kinds",
            `The change isn't valid: ${issue?.message ?? "invalid"}`,
          );
        }
        let next: unknown[];
        try {
          next = changeToolKinds(s.settings.get().policy.toolKinds, parsed.data);
        } catch (error) {
          if (!(error instanceof ToolKindChangeError)) throw error;
          throw new ServiceError(
            error.code === "tool_kind_exists" ? 409 : 400,
            error.code,
            error.message,
          );
        }
        const settings = s.settings.update({ policy: { toolKinds: next } } as SettingsPatch);
        s.store.append([{ type: "settings.updated", sessionId: null, payload: { settings } }]);
        void s.toolKinds.changed();
        return c.json(settings);
      })
      .post("/shutdown", async (c) => {
        const body = (await c.req.json().catch(() => ({}))) as { stopRunner?: boolean };
        ctx.shutdown({ stopRunner: body.stopRunner === true });
        return c.json({ ok: true as const });
      })
  );
}

export type ApiRoutes = ReturnType<typeof createApi>;

/**
 * Refuse a settings change whose `policy` isn't `{ toolKinds: ToolKindRule[] }` (§7): the
 * rules are read loosely from the file, so without this a bad entry would be dropped and a
 * declared tool quietly left ungated.
 */
export function assertPolicyPatch(patch: unknown): void {
  const policy = (patch as { policy?: unknown }).policy;
  if (policy === undefined) return;
  const refuse = (why: string) => {
    throw new ServiceError(400, "invalid_tool_kinds", why);
  };
  if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
    refuse("Policy is set as { toolKinds: [...] }");
  }
  const extra = Object.keys(policy as object).find((k) => k !== "toolKinds");
  if (extra !== undefined) refuse(`Policy has no setting named ${extra}`);
  const rules = (policy as { toolKinds?: unknown }).toolKinds;
  if (rules === undefined) return;
  const parsed = ToolKindRules.safeParse(rules);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? ` (${issue.path.join(".")})` : "";
    refuse(`The tool kinds aren't valid${where}: ${issue?.message ?? "invalid"}`);
  }
}

function buildSnapshot(ctx: ApiContext): Snapshot {
  const s = ctx.services;
  // Read the head first: anything appended later arrives through the WebSocket.
  const seq = s.store.headSeq();
  return {
    seq,
    serverVersion: AGENT_RISHI_VERSION,
    generatedAt: new Date().toISOString(),
    settings: s.settings.get(),
    projects: s.projects.list(),
    sessions: snapshotSessions(s.db),
    archivedSessionCounts: archivedSessionCounts(s.db),
    inbox: s.inbox.list({ status: "open" }),
    automations: s.db.select().from(automations).all().map(rowToAutomation),
    scheduled: s.orchestration.automation.listScheduledRuns(null, 20),
    roleSessions: s.orchestration.roles.refs(),
    ...ctx.runnerStatus(),
  };
}

/** Running and waiting sessions and open inbox items, for the desktop tray and badge (§17). */
function buildActivity(s: AppServices): ActivitySummary {
  const active = s.db
    .select({ status: sessions.status })
    .from(sessions)
    .where(inArray(sessions.status, ["starting", "running", "waiting"]))
    .all() as Array<{ status: Session["status"] }>;
  return summarizeActivity(active, s.inbox.openStatuses());
}
