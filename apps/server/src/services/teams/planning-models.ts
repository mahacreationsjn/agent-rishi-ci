import {
  type Capability,
  type Connection,
  connectionSource,
  isActiveSession,
  type ModelPrice,
  type PlanningModelStage,
  type PlanningRun,
  type Project,
  planningStepWorkKey,
  type RoleTemplateModel,
  StartSessionRequest,
  signInSource,
  type TeamSession,
  teamStepWorkKey,
} from "@agent-rishi/contracts";
import { and, asc, desc, eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { items, turns } from "../../db/schema";
import type { ModelService } from "../models/model-service";
import type { RouteTarget, RoutingService } from "../models/routing";
import { movesRole } from "../orchestration/role-fallback";
import { projectDefaultProvider } from "../projects/project-config";
import type { RunnerPort } from "../runner-port";
import { roleWorkspace } from "../sessions/launcher-helpers";
import type { SessionRepo } from "../sessions/repo";
import type { SessionService } from "../sessions/session-service";
import { findPrice } from "../usage/prices";
import { answeringModel, chooseExactModel } from "./exact-model";
import { planningPrompt } from "./planning-prompt";
import { modelStage, planningReports } from "./planning-state";
import { reportJson } from "./planning-step";
import { sessionLook } from "./team-evidence";
import { compactionOf, contextWindow } from "./team-input";
import type {
  PlanningModelSelection,
  TeamModelObservation,
  TeamModelSelection,
} from "./team-models";

export type { TeamModelObservation, TeamModelSelection };

export interface PlanningModels {
  choose(run: PlanningRun, project: Project): PlanningModelSelection;
  start(run: PlanningRun, stage: PlanningModelStage, target: RouteTarget): Promise<void>;
  observe(sessionId: string): TeamModelObservation;
  retire(sessionId: string): Promise<unknown>;
}

interface Dependencies {
  db: Db;
  repo: SessionRepo;
  runner: RunnerPort;
  sessions: SessionService;
  routing: RoutingService;
  models: ModelService;
  toolKindsRequired: () => boolean;
  prices?: () => ModelPrice[];
  connections?: () => readonly Connection[];
  integrationAccess?: (team: TeamSession, project: Project) => boolean | undefined;
  /** Removes the checkout of its run's commit that a role worked in, if it had one. */
  removeCheckout?: (sessionId: string) => Promise<unknown>;
  canUseConnection?: (team: TeamSession, projectId: string, connectionId: string | null) => boolean;
}

const REFUSED_FOR_MS = 60 * 60_000;
const sourceKey = (provider: string, connectionId: string | null) =>
  `${provider}\n${connectionId ?? ""}`;

export class SessionPlanningModels implements PlanningModels {
  constructor(private readonly deps: Dependencies) {}

  choose(run: PlanningRun, project: Project): PlanningModelSelection {
    const stage = modelStage(run);
    if (!stage) return { status: "waiting_model", reason: "planning_stage_has_no_model" };
    const selection = this.chooseRole(project, {
      team: {
        teamId: "planning",
        runId: run.id,
        roleId: planningReports[stage].role,
      },
      excluded: stage === "review" && run.planProvider ? [run.planProvider] : [],
    });
    return "status" in selection && selection.status === "waiting_permission"
      ? { status: "waiting_model", reason: selection.reason }
      : selection;
  }

  chooseRole(
    project: Project,
    request: {
      team: TeamSession;
      excluded: readonly string[];
      model?: RoleTemplateModel;
    },
  ): TeamModelSelection {
    const { runner, routing, sessions, models } = this.deps;
    const integration = this.deps.integrationAccess?.(request.team, project);
    if (integration === false)
      return { status: "waiting_permission", reason: "team_integration_grant_needed" };
    const unavailable = (reason: string): TeamModelSelection => ({
      status: "waiting_model",
      reason,
    });
    if (!runner.isConnected()) return unavailable("runner_disconnected");
    const budget = (connection: string) =>
      sessions.budgetHolds({
        projectId: project.id,
        role: "agent",
        connection,
        sessionId: null,
        team: request.team,
      });
    const wantedConnProvider =
      request.model?.preference?.kind === "connection" ? request.model.preference.provider : null;
    let vaultRefused = false;
    const refusedHere = this.refusedIn(project.id, request.team.runId);
    const eligible = (target: RouteTarget) => {
      if (refusedHere.has(sourceKey(target.provider, target.connectionId))) return "refused_before";
      if (wantedConnProvider) {
        const conn = target.connectionId
          ? this.deps.connections?.().find((c) => c.id === target.connectionId)
          : undefined;
        if (!conn || conn.provider !== wantedConnProvider) return "connection_provider_mismatch";
      }
      if (request.excluded.includes(target.provider)) return "same_provider";
      const adapter = runner.providers().find(({ id }) => id === target.provider);
      if (!adapter?.capabilities.readOnly) return "read_only_required";
      if (this.deps.toolKindsRequired() && !adapter.capabilities.toolKinds)
        return "tool_kinds_required";
      if (target.connectionId && runner.apiConnections?.() !== true)
        return "api_connections_required";
      const capability = request.model?.capability;
      const refused =
        capability && capability !== "code-agent" ? models.refusal(target, capability) : null;
      if (refused) return refused;
      const rights = request.team.permissions?.rights ?? [];
      if (
        (rights.some((right) => right !== "read-repository") || integration === true) &&
        (!adapter.capabilities.mcp || !runner.mcpProxyUrl())
      )
        return "team_tools_required";
      if (this.deps.canUseConnection?.(request.team, project.id, target.connectionId) === false) {
        vaultRefused = true;
        return "team_vault_grant_needed";
      }
      return null;
    };
    if (request.model?.exact) {
      const deps = { routing, connections: this.deps.connections?.() ?? [] };
      const chosen = chooseExactModel(request.model.exact, deps, eligible, budget);
      return vaultRefused
        ? { status: "waiting_permission", reason: "team_vault_grant_needed" }
        : chosen;
    }
    const choices = routing.candidates("agent", eligible, budget);
    const order = this.preference(request.model?.preference?.kind);
    const preferred = choices
      .flatMap((choice) => ("target" in choice ? [choice.target] : []))
      .sort(order)[0];
    if (preferred) return { target: preferred };
    if (choices.some((choice) => "budgetHolds" in choice && choice.budgetHolds?.length)) {
      return { status: "waiting_budget", reason: "usage_budget" };
    }
    const reason = request.excluded.length ? "different_provider_required" : "no_eligible_model";
    const waiting = (): TeamModelSelection =>
      vaultRefused
        ? { status: "waiting_permission", reason: "team_vault_grant_needed" }
        : unavailable(reason);
    if (choices.length) return waiting();

    let held = false;
    const fallback: RouteTarget[] = [];
    for (const conn of this.deps.connections?.() ?? []) {
      const source = connectionSource(conn.id);
      const orderedModels = [
        ...conn.models.filter((m) => m.toolCheck?.result === "passed"),
        ...conn.models.filter(
          (m) => m.toolCheck?.result !== "passed" && m.toolCheck?.result !== "failed",
        ),
      ];
      for (const m of orderedModels) {
        // Judged as a routing choice is, so one at its usage limit isn't started over and over.
        const choice = routing.evaluateChoice({ source, model: m.id }, "agent", eligible, budget);
        if ("target" in choice) fallback.push(choice.target);
        else if (choice.budgetHolds?.length) held = true;
      }
    }
    // The provider the user gave agents first, then in the runner's order.
    const own = sessions.configuredProvider("agent", projectDefaultProvider(project));
    const adapters = [...runner.providers()].sort((a, b) => +(b.id === own) - +(a.id === own));
    for (const adapter of adapters) {
      const target = { provider: adapter.id, model: null, connectionId: null };
      const source = signInSource(adapter.id);
      if (
        eligible(target) ||
        !routing.ready(adapter.id) ||
        models.refusal(target, "code-agent", { unnamedDefault: true })
      )
        continue;
      if (budget(source).length) {
        held = true;
        continue;
      }
      fallback.push(target);
    }
    const target = fallback.sort(order)[0];
    if (target) return { target };
    if (held) return { status: "waiting_budget", reason: "usage_budget" };
    return waiting();
  }

  /**
   * Where this run's sessions were refused lately (signed out, too old, a model the account can't
   * use): passed over for a while, so the step goes on elsewhere and comes back once it may work.
   */
  private refusedIn(projectId: string, runId: string): Set<string> {
    const since = Date.now() - REFUSED_FOR_MS;
    const out = new Set<string>();
    for (const s of this.deps.repo.list({ projectId })) {
      if (s.team?.runId !== runId || Date.parse(s.updatedAt) < since) continue;
      const turnId = this.deps.repo.latestRootTurnId(s);
      const error = turnId ? this.deps.repo.turn(s.id, turnId)?.error : s.startError;
      // A usage limit is kept with its reset by the routing (`UsageLimits`).
      if (error && error.kind !== "usage_limit" && movesRole(error)) {
        out.add(sourceKey(s.provider, s.connectionId ?? null));
      }
    }
    return out;
  }

  private preference(kind?: NonNullable<RoleTemplateModel["preference"]>["kind"]) {
    const supported = (target: RouteTarget, capability: Capability) =>
      this.deps.models.refusal(target, capability) === null ? 0 : 1;
    const prices = kind === "cheaper" ? this.deps.prices?.() : undefined;
    const cost = (target: RouteTarget) => {
      const model =
        target.model ??
        this.deps.runner
          .providers()
          .find(({ id }) => id === target.provider)
          ?.models.find((model) => model.isDefault)?.id;
      const price = model ? findPrice(target.provider, model, prices) : null;
      return price ? price.inputPerMTok + price.outputPerMTok : Number.MAX_VALUE;
    };
    return (a: RouteTarget, b: RouteTarget) =>
      kind === "cheaper"
        ? cost(a) - cost(b)
        : kind === "stronger"
          ? supported(a, "reasoning") - supported(b, "reasoning")
          : 0;
  }

  async start(run: PlanningRun, stage: PlanningModelStage, target: RouteTarget): Promise<void> {
    if (!run.active) throw new Error("No planning session was claimed");
    const { role } = planningReports[stage];
    await this.startRole(
      {
        sessionId: run.active.sessionId,
        projectId: run.projectId,
        title: `Planning Team · ${role}`,
        prompt: planningPrompt(run, stage),
        team: { teamId: "planning", runId: run.id, roleId: role },
        workKey: planningStepWorkKey(run.active.sessionId),
      },
      target,
    );
  }

  async startRole(
    request: {
      sessionId: string;
      projectId: string;
      title: string;
      prompt: string;
      team: TeamSession;
      workKey?: string;
      /** The commit its role reads, in a checkout of its own. */
      commit?: string;
    },
    target: RouteTarget,
  ): Promise<void> {
    await this.deps.sessions.start(
      StartSessionRequest.parse({
        projectId: request.projectId,
        role: "agent",
        provider: target.provider,
        ...(target.model ? { model: target.model } : {}),
        ...(target.connectionId ? { connectionId: target.connectionId } : {}),
        autonomy: "read_only",
        workspace: roleWorkspace(request.team, request.commit),
        title: request.title,
        workKey: request.workKey ?? teamStepWorkKey(request.sessionId),
        startedBy: { kind: "pm" },
        input: { text: request.prompt },
      }),
      {
        reservedSessionId: request.sessionId,
        team: request.team,
        ...(request.team.capability ? { teamModel: target.model } : {}),
      },
    );
  }

  observe(sessionId: string): TeamModelObservation {
    const row = this.deps.repo.find(sessionId);
    if (!row) return { state: "missing" };
    const { session } = row;
    const turn = session.rootThreadId
      ? this.deps.db
          .select()
          .from(turns)
          .where(and(eq(turns.sessionId, sessionId), eq(turns.threadId, session.rootThreadId)))
          .orderBy(asc(turns.startedAt))
          .limit(1)
          .get()
      : undefined;
    if (!turn && session.startError?.code === "team_vault_grant_needed") {
      return {
        state: "failed",
        counted: false,
        reason: session.startError.code,
        tryOtherModel: true,
      };
    }
    if (!turn && row.startMeta?.pending?.uncertain) {
      return { state: "failed", counted: true, reason: "uncertain_planning_dispatch" };
    }
    if (
      !turn &&
      (row.startMeta?.pending?.heldBy?.length ||
        this.deps.sessions.roleQueue(sessionId).some((message) => message.heldBy?.length))
    ) {
      return { state: "held" };
    }
    if (
      !turn &&
      session.status === "idle" &&
      (this.deps.sessions.launching.has(sessionId) || this.deps.sessions.hasOutbox(sessionId))
    )
      return { state: "pending" };
    if (turn?.status === "completed") {
      const final = this.deps.db
        .select()
        .from(items)
        .where(
          and(
            eq(items.sessionId, sessionId),
            eq(items.turnId, turn.id),
            eq(items.threadId, turn.threadId),
            eq(items.kind, "assistant_message"),
          ),
        )
        .orderBy(desc(items.position))
        .limit(1)
        .get()?.data;
      const compacted = compactionOf(this.deps.db, session, turn);
      try {
        const report = reportJson(final?.kind === "assistant_message" ? final.text : "");
        const { runner, connections } = this.deps;
        const from = answeringModel(session, turn.usage, runner.providers(), connections?.() ?? []);
        const look = sessionLook(this.deps.db, session);
        return { state: "finished", provider: session.provider, report, compacted, look, ...from };
      } catch {
        return { state: "failed", counted: true, reason: "invalid_planning_report", compacted };
      }
    }
    // At its usage limit, signed out, too old or refusing the model: `choose` passes it over.
    const refused = turn ? turn.error : session.startError;
    if (refused && movesRole(refused)) {
      return {
        state: "failed",
        counted: Boolean(turn),
        reason: "planning_model_limited",
        tryOtherModel: true,
      };
    }
    if (session.status === "waiting") {
      return { state: "failed", counted: Boolean(turn), reason: "planning_session_needs_input" };
    }
    if (turn?.status === "failed" || turn?.status === "interrupted" || !isActiveSession(session)) {
      return { state: "failed", counted: Boolean(turn), reason: "planning_session_interrupted" };
    }
    return { state: turn ? "started" : "pending" };
  }

  /** How many tokens a target's model takes, or null when nothing says so. */
  window(target: RouteTarget, exact?: RoleTemplateModel["exact"]): number | null {
    const { db, runner, connections } = this.deps;
    const lists = { connections: connections?.() ?? [], providers: runner.providers() };
    return contextWindow(target, exact, { db, ...lists });
  }

  async retire(sessionId: string): Promise<void> {
    await this.deps.sessions.stop(sessionId);
    // Nobody waits for it: what can't be removed now is removed later.
    void this.deps.removeCheckout?.(sessionId);
  }
}
