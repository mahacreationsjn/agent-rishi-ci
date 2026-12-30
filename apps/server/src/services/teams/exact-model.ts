import {
  type Connection,
  connectionHarness,
  connectionSource,
  type ExactModel,
  type ModelProof,
  type ProviderInfo,
  provesEnough,
  type ReportModel,
  type RoleTemplateFile,
  type RouteChoice,
  type Session,
  type TeamRun,
  type Usage,
} from "@agent-rishi/contracts";
import type { RouteTarget, RoutingService } from "../models/routing";

/** Roles that run on one exact model, or not at all (`docs/research-quality-design.md` §4). */

type Connections = readonly Pick<Connection, "id" | "name" | "provider" | "vaultItemId">[];
const NAMED = "connection:";

/** The routing source an exact model means on this computer, or why it means none. */
function sourceOf(
  { source }: Pick<ExactModel, "source">,
  connections: Connections,
): { source: string; connection?: Connections[number] } | { problem: string } {
  if (!source.startsWith(NAMED)) return { source };
  const name = source.slice(NAMED.length);
  const [connection, another] = connections.filter((c) => c.name === name);
  if (!connection) return { problem: `no connection is named "${name}"` };
  if (another) return { problem: `two connections are named "${name}"` };
  return { source: connectionSource(connection.id), connection };
}

/** The most a source can say about which model answered. */
function provable({ source, connection }: { source: string; connection?: Connections[number] }) {
  const cli = connection ? connectionHarness(connection.provider) : source.split(":")[1];
  // OpenCode repeats the name it was given. Agent Rishi's proxy, which adds a key, reads the answer.
  if (cli === "opencode") return connection?.vaultItemId ? "answer" : "asked";
  return cli === "claude" || cli === "codex" ? "cli" : "asked";
}

/** People's words for a model and where it runs. */
const label = ({ source, model }: ExactModel) =>
  `${model} (${source.slice(source.indexOf(":") + 1)})`;

/** Why a role's exact model can't work on this computer whatever happens, or null. */
export function exactModelProblem(role: RoleTemplateFile, connections: Connections): string | null {
  const { exact } = role.model;
  if (!exact) return null;
  const found = sourceOf(exact, connections);
  if ("problem" in found) return `Role "${role.id}" can't run: ${found.problem}`;
  if (!exact.proof || provesEnough(provable(found), exact.proof)) return null;
  return `Role "${role.id}": ${label(exact)} can't give the proof "${exact.proof}", only "${provable(found)}"`;
}

/** Where a role's exact model runs now, or what it waits for. It has no second choice. */
export function chooseExactModel(
  exact: ExactModel,
  deps: { routing: RoutingService; connections: Connections },
  ...judge: [
    eligible: (target: RouteTarget) => string | null,
    budget: Parameters<RoutingService["evaluateChoice"]>[3],
  ]
): { target: RouteTarget } | { status: "waiting_budget" | "waiting_model"; reason: string } {
  const found = sourceOf(exact, deps.connections);
  const unavailable = (name: string, why: string) => ({
    status: "waiting_model" as const,
    reason: `exact_model_unavailable:${name} (${exact.model}): ${why}`,
  });
  const name = exact.source.slice(exact.source.indexOf(":") + 1);
  if ("problem" in found) return unavailable(name, found.problem);
  const choice = deps.routing.evaluateChoice(
    { source: found.source, model: exact.model } as RouteChoice,
    "agent",
    ...judge,
  );
  if ("target" in choice) return { target: choice.target };
  if (choice.budgetHolds?.length) return { status: "waiting_budget", reason: "usage_budget" };
  return unavailable(name, choice.detail);
}

/** Which model a session's report is from, and what its CLI's short names (`opus`) stand for. */
export interface AnsweringModel {
  model: ReportModel;
  aliases: Record<string, string>;
}

export function answeringModel(
  { provider, model, connectionId }: Pick<Session, "provider" | "model" | "connectionId">,
  usage: Usage | null,
  providers: readonly Pick<ProviderInfo, "id" | "models">[],
  connections: Connections,
): AnsweringModel {
  const listed = providers.find(({ id }) => id === provider)?.models ?? [];
  return {
    model: {
      source: connections.find(({ id }) => id === connectionId)?.name ?? provider,
      asked: model || null,
      answered: usage?.answered?.models ?? [],
      proof: usage?.answered?.known ?? "asked",
    },
    aliases: Object.fromEntries(
      listed.flatMap((m) => (m.resolvedId ? [[m.id, m.resolvedId]] : [])),
    ),
  };
}

/** A name without what a CLI adds to it: `claude-opus-5-5[1m]`. */
export const plainName = (name: string) => name.replace(/\[[^\]]*\]$/, "");

/** Why a report isn't from the model its role names, as the run's reason, or null. */
export function wrongModel(
  { exact }: RoleTemplateFile["model"],
  answer: ReportModel | undefined,
  aliases: Readonly<Record<string, string>> = {},
): string | null {
  if (!exact) return null;
  const full = Object.hasOwn(aliases, exact.model) ? aliases[exact.model] : undefined;
  const names = [exact.model, ...(full ? [full] : []), ...(exact.answersAs ?? [])];
  const good = new Set(names.map(plainName));
  const others = (answer?.answered ?? []).filter((name) => !good.has(plainName(name)));
  if (others.length) return `other_model_answered:${exact.model}:${others.join(",")}`;
  const proof: ModelProof = answer?.proof ?? "asked";
  if (exact.proof && !provesEnough(proof, exact.proof)) return `model_not_proven:${exact.model}`;
  return null;
}

/** The run's exact models outside the owner's list for agents, in words; none for an empty list. */
export function unlistedModels(
  roles: readonly RoleTemplateFile[],
  list: readonly Pick<RouteChoice, "source" | "model">[],
  connections: Connections,
): string[] {
  if (!list.length) return [];
  return roles.flatMap(({ name, model: { exact } }) => {
    if (!exact) return [];
    const found = sourceOf(exact, connections);
    const listed =
      "source" in found &&
      list.some(({ source, model }) => source === found.source && model === exact.model);
    return listed
      ? []
      : [`${name} runs on ${label(exact)}, which isn't in your list of models for agents`];
  });
}

/** The run with its unlisted models as they are now: a new one takes back the approval. */
export function withUnlisted(run: TeamRun, now: string[]): TeamRun {
  const known = run.unlistedModels ?? [];
  if (now.every((model) => known.includes(model))) return run;
  const { permissionApproval: _, ...rest } = run;
  return { ...rest, unlistedModels: [...new Set([...known, ...now])] };
}

const PROOF: Record<ModelProof, string> = {
  answer: "named in the API's own answers",
  cli: "as its agent CLI says",
  asked: "as asked for; what answered isn't known",
};

/** A report's model as the owner reads it. */
export function modelLine({ source, asked, answered, proof }: ReportModel): string {
  const names = answered.length ? answered.join(", ") : (asked ?? "the default model");
  return `Model: ${names} (${source}), ${PROOF[proof]}`;
}
