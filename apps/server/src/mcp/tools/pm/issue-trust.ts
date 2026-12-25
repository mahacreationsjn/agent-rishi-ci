import { FACTORY_HOLD_LABEL, type Project, type Session } from "@agent-rishi/contracts";
import type { AuthorTrust } from "../../../services/automations/author-trust";
import type { AppServices } from "../../../services/container";
import { untrustedCommenters } from "../../../services/factory/comment-trust";
import { FACTORY_LABEL } from "../../../services/factory/intake";
import { ToolError } from "../../define";

/**
 * Untrusted issues and the PM's own tools (#137, §10). In a turn that a triage run, a GitHub
 * or factory notice, a wake-up or another agent started, the PM reads issues anyone can write.
 * So in those turns its tools refuse to start work on an issue whose author isn't trusted:
 * only the user's own words (a message to the PM, or one the orchestrator passes on from a
 * turn the user started) can do that. Prompt wording alone is not the barrier.
 */

/** Who calls a PM tool: its token's session, through MCP or a UI handler. */
interface Caller {
  caller: "mcp" | "ui";
  sessionId: string | null;
}

/** Whether the caller's current turn carries the user's own request. */
export function userAskedThisTurn(services: AppServices, caller: Caller): boolean {
  return services.orchestration.loops.humanLed(caller);
}

/** The issues a `start_session` call names: `issueNumber` and an `issue:<n>` work key. */
export function issuesNamed(input: { issueNumber?: number; workKey?: string }): number[] {
  const fromKey = /^issue:#?(\d+)\b/.exec(input.workKey ?? "")?.[1];
  const numbers = [input.issueNumber, fromKey ? Number(fromKey) : undefined];
  return [...new Set(numbers.filter((n): n is number => n !== undefined && n > 0))];
}

/** The issues a handoff brief is about: its work item's, and the issue its source session worked on. */
export function handoffIssues(
  services: AppServices,
  handoff: { factoryItemId?: string; sourceSessionId?: string } | undefined,
): number[] {
  const { factoryItemId, sourceSessionId } = handoff ?? {};
  const item = factoryItemId ? services.factory.data.item(factoryItemId) : undefined;
  const source = sourceSessionId ? services.sessionRepo.find(sourceSessionId)?.session : undefined;
  const numbers = [item?.issue?.number, source?.issue?.number];
  return [...new Set(numbers.filter((n) => n !== undefined))];
}

/**
 * Refuse to start a session on issues whose author isn't trusted (the rule triage uses), unless
 * the user asked for it in this turn. Projects without GitHub issues have no outside authors.
 */
export async function assertTrustedIssues(
  services: AppServices,
  caller: Caller,
  project: Project,
  numbers: number[],
): Promise<void> {
  if (project.kind !== "github" || userAskedThisTurn(services, caller)) return;
  for (const number of numbers) {
    const trust = await services.automations.triage.issueAuthorTrust(project, number);
    if (!trust.trusted) throw new ToolError(startRefusal(number, trust));
  }
}

/**
 * The same for new work: without the user's word it must name an issue, and a trusted one. What
 * the PM leaves out can't be checked, and a stranger's issue can talk it into leaving it out.
 */
export async function assertMayStartOnIssues(
  services: AppServices,
  caller: Caller,
  project: Project,
  numbers: number[],
): Promise<void> {
  if (project.kind === "github" && !numbers.length && !userAskedThisTurn(services, caller)) {
    throw new ToolError(
      `Not started: this names no issue, and this turn wasn't started by the user's own message, so only work on a trusted author's issue can start in it. If it is for such an issue, pass its number as issueNumber. Otherwise ${raise(services, caller)}. Don't call start_session for it again in this turn.`,
    );
  }
  await assertTrustedIssues(services, caller, project, numbers);
}

/**
 * Refuse what starts work without naming an issue to check (a team, a planning run), unless the
 * user asked for it in this turn. Projects without GitHub issues have no outside authors.
 */
export function assertUserStarts(
  services: AppServices,
  caller: Caller,
  project: Project,
  tool: string,
): void {
  if (project.kind !== "github" || userAskedThisTurn(services, caller)) return;
  throw new ToolError(
    `Not started: only the user starts this in a GitHub project, where strangers can write issues, and this turn wasn't started by the user's own message. If it is worth doing, ${raise(services, caller)}. Don't call ${tool} for it again in this turn.`,
  );
}

/**
 * Refuse to steer an agent session on a stranger's issue, or one the user started themselves,
 * unless the user asked for it in this turn (the rule for joining one with `start_session`).
 */
export async function assertMaySteer(
  services: AppServices,
  caller: Caller,
  project: Project,
  session: Session,
): Promise<void> {
  if (project.kind !== "github" || userAskedThisTurn(services, caller)) return;
  if (session.startedBy.kind === "user") {
    throw new ToolError(
      `Not sent: the user started that session, and this turn wasn't started by the user's own message. If it matters, ${raise(services, caller)}.`,
    );
  }
  await assertTrustedIssues(
    services,
    caller,
    project,
    handoffIssues(services, { sourceSessionId: session.id }),
  );
}

/** Labels that make Agent Rishi start, take in or hold work: its own, and those automations wait for. */
export function controlLabels(services: AppServices, projectId: string): Set<string> {
  const { automations } = services.automations.list(projectId);
  const awaited = automations.flatMap(({ automation: { trigger } }) =>
    trigger.type === "event" ? (trigger.filter?.labels ?? []) : [],
  );
  return new Set([FACTORY_LABEL, FACTORY_HOLD_LABEL, ...awaited].map((l) => l.toLowerCase()));
}

/** How the PM puts something to the user from a turn that isn't theirs. */
function raise(services: AppServices, caller: Caller): string {
  return caller.sessionId && services.factory.isUnattended(caller.sessionId)
    ? "record it with factory_record_decision (needsHuman: true)"
    : "ask them with ask_user";
}

/**
 * Whether a handoff may carry the memory (§8.5): what the user said is private, so never to work
 * on an issue a stranger opened or commented on, or when GitHub can't say, nor on a pull request
 * (but a factory item's own, when only trusted people commented there).
 */
export async function mayCarryMemory(
  services: AppServices,
  project: Project,
  input: {
    issueNumber?: number;
    workKey?: string;
    factoryItemId?: string;
    sourceSessionId?: string;
    planningRunId?: string;
    teamRunId?: string;
    /** The session the brief is sent to, when it joins one. */
    joinedSessionId?: string;
  },
): Promise<boolean> {
  const { ctx } = services.factory;
  if (!ctx.memory?.work.on() || input.workKey?.startsWith("pr:")) return false;
  if (project.kind !== "github") return true;
  // A run doesn't say whose issue it came from.
  if (input.planningRunId || input.teamRunId) return false;
  const sessions = [input.sourceSessionId, input.joinedSessionId].flatMap((id) => {
    const session = id ? services.sessionRepo.find(id)?.session : undefined;
    return session ? [session] : [];
  });
  if (sessions.some((s) => s.workKey.startsWith("pr:"))) return false;
  const item = input.factoryItemId && services.factory.data.item(input.factoryItemId);
  if (item && (await untrustedCommenters(ctx, item))?.length !== 0) return false;
  const numbers = [
    ...issuesNamed(input),
    ...handoffIssues(services, input),
    ...sessions.flatMap((s) => [
      ...issuesNamed({ workKey: s.workKey }),
      ...(s.issue ? [s.issue.number] : []),
    ]),
  ];
  for (const number of new Set(numbers)) {
    const { trusted } = await services.automations.triage.issueAuthorTrust(project, number);
    if (!trusted) return false;
    const work = {
      id: `issue:${number}`,
      projectId: project.id,
      issue: { number, url: "" },
      pr: null,
    };
    if ((await untrustedCommenters(ctx, work))?.length !== 0) return false;
  }
  return true;
}

/** Refuse `factory_admit_issue` unless the user asked for it in this turn. */
export function assertMayAdmit(services: AppServices, caller: Caller): void {
  if (userAskedThisTurn(services, caller)) return;
  throw new ToolError(
    `Not let in: only the user can let in an issue whose author isn't trusted, and this turn wasn't started by the user's own message. It stays in the factory's ignored list, where the user can let it in. If it looks worth taking on, ${raise(services, caller)}. Don't call factory_admit_issue for it again in this turn.`,
  );
}

/** Refuse what only a person decides (`what`), unless the user asked for it in this turn. */
export function assertUserAsked(
  services: AppServices,
  caller: Caller,
  what: string,
  tool: string,
): void {
  if (userAskedThisTurn(services, caller)) return;
  throw new ToolError(
    `Not done: ${what}, and this turn wasn't started by the user's own message. If it matters, ${raise(services, caller)}. Don't call ${tool} for it again in this turn.`,
  );
}

/**
 * Refuse `factory_retry_item` on work from an untrusted author (let in by a person) unless the
 * user asked for it in this turn: running it again is the same call as letting it in. Work from
 * trusted authors the PM may retry on its own.
 */
export function assertMayRetry(
  services: AppServices,
  caller: Caller,
  item: { trust: "trusted" | "untrusted" | "admitted" },
): void {
  if (item.trust === "trusted" || userAskedThisTurn(services, caller)) return;
  throw new ToolError(
    `Not retried: this work comes from an issue whose author isn't trusted, and this turn wasn't started by the user's own message, so only the user can run it again. If it looks worth retrying, ${raise(services, caller)}. Don't call factory_retry_item for it again in this turn.`,
  );
}

function startRefusal(number: number, { author, checked, unattended }: AuthorTrust): string {
  const who = author ? `@${author}` : "an unknown author";
  const why = unattended
    ? "a project manager in a turn the user didn't start"
    : checked
      ? `${who}, who isn't a trusted author and has no write access to the repository`
      : `${who}, who isn't a trusted author (Agent Rishi couldn't check their write access on GitHub)`;
  return `Not started: issue #${number} was opened by ${why}, and this turn wasn't started by the user's own message, so only the user can decide to start work on it. Put it in their inbox instead: report_triage with decision "ready" and a short summary asks them "Should I take this on?". Don't call start_session for it again in this turn.`;
}
