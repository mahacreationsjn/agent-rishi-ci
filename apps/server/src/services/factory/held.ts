import type {
  BudgetHold,
  FactoryItem,
  FactoryLoop,
  Project,
  SendMessageResponse,
  Session,
  StartSessionResponse,
} from "@agent-rishi/contracts";
import { isFactoryMode } from "@agent-rishi/contracts";
import { closedIssueOf } from "./closed-issues";
import type { FactoryContext } from "./context";
import { freeSlots, localDay } from "./policy";
import { prGone } from "./pr-gone";
import { recheckOf } from "./recheck";
import { LENS_WORK_KEY_PREFIX, REVIEW_WORK_KEY_PREFIX, SCOUT_WORK_KEY } from "./sessions";
import { FINISHED_STAGES } from "./store";

export type HeldOutcome = { status: "held"; heldBy: BudgetHold[] };
export type MessageOutcome = { status: "sent" | "queued" | "steered" } | HeldOutcome;
export type StartTurnOutcome = { status: "sent" } | HeldOutcome;

export type FactoryAdmitDecision = "admit" | "defer" | "drop";

export interface FactoryAdmission {
  admitStart(session: Session): Promise<FactoryAdmitDecision> | FactoryAdmitDecision;
  admitMessage(
    session: Session,
    messageId: string,
  ): Promise<FactoryAdmitDecision> | FactoryAdmitDecision;
  onReleased?(): void;
}

/** True when `start()` returned a queued session held by a budget. */
export function isHeldStart(
  res: StartSessionResponse,
): res is Extract<StartSessionResponse, { status: "queued" }> & { heldBy: BudgetHold[] } {
  return res.status === "queued" && Array.isArray(res.heldBy) && res.heldBy.length > 0;
}

/** True when `send()` queued a message held by a budget. */
export function isHeldSend(
  res: SendMessageResponse,
): res is { status: "queued"; heldBy: BudgetHold[] } {
  return res.status === "queued" && Array.isArray(res.heldBy) && res.heldBy.length > 0;
}

/** Human-readable item note when factory model work waits on a budget hold. */
export function heldNote(heldBy: readonly BudgetHold[], prefix = "Held by budget"): string {
  const first = heldBy[0];
  if (!first) return prefix;
  return `${prefix}: ${first.reason}`;
}

/**
 * Tracks deferred side effects (stage/attempt/deadline updates) for held factory starts and
 * messages so they apply only when `BudgetRelease` admits and hands the work to the runner.
 */
export class FactoryHeldIntents {
  private readonly startHooks = new Map<string, (session: Session) => void>();
  private readonly messageHooks = new Map<string, (session: Session) => void>();

  onStartAdmit(sessionId: string, fn: (session: Session) => void): void {
    this.startHooks.set(sessionId, fn);
  }

  onMessageAdmit(messageId: string, fn: (session: Session) => void): void {
    this.messageHooks.set(messageId, fn);
  }

  takeStartHook(sessionId: string): ((session: Session) => void) | undefined {
    const fn = this.startHooks.get(sessionId);
    if (fn) this.startHooks.delete(sessionId);
    return fn;
  }

  takeMessageHook(messageId: string): ((session: Session) => void) | undefined {
    const fn = this.messageHooks.get(messageId);
    if (fn) this.messageHooks.delete(messageId);
    return fn;
  }

  hasMessageHook(messageId: string): boolean {
    return this.messageHooks.has(messageId);
  }
}

/**
 * Factory admission gate invoked by `BudgetRelease` when a budget hold clears (§8, F10b2):
 * re-checks kill switch, drain/pause, daily cap, slots, and item/PR validity before launching.
 */
function findProject(ctx: FactoryContext, projectId: string | null): Project | null {
  if (!projectId) return null;
  try {
    return ctx.projects.get(projectId);
  } catch {
    return null;
  }
}

export function createFactoryAdmission(
  ctx: FactoryContext,
  intents: FactoryHeldIntents,
  onReleased: () => void,
): FactoryAdmission {
  const admitStart = (session: Session): FactoryAdmitDecision => {
    const project = findProject(ctx, session.projectId);
    if (!project || project.archivedAt || !isFactoryMode(project.autonomyMode)) {
      intents.takeStartHook(session.id);
      return "drop";
    }
    const loop = ctx.store.loop(project.id);
    if (!loop) {
      intents.takeStartHook(session.id);
      return "drop";
    }
    if (project.killSwitch || loop.state === "stopped") return "defer";

    const isRevert = session.workKey.startsWith("factory:revert:");
    const isScout =
      session.workKey === SCOUT_WORK_KEY || session.workKey.startsWith(LENS_WORK_KEY_PREFIX);
    const isReviewer = session.workKey.startsWith(REVIEW_WORK_KEY_PREFIX);
    const isIntegrator = session.workKey.startsWith("factory:integrate:");

    if (!isRevert && !checkLoopActive(ctx, project, loop, isScout)) {
      return isScout && (loop.state === "draining" || project.autonomyMode !== "dark_factory")
        ? "drop"
        : "defer";
    }

    const item = findOwnedItem(ctx, project.id, session.id, isReviewer);
    if (isScout) {
      if (project.autonomyMode !== "dark_factory" || loop.state === "draining") {
        intents.takeStartHook(session.id);
        return "drop";
      }
      if (
        loop.scout.sessionId !== session.id &&
        !Object.values(loop.scout.lensSessions).includes(session.id)
      ) {
        intents.takeStartHook(session.id);
        return "drop";
      }
    } else if (isReviewer) {
      if (
        !item ||
        item.stage !== "verifying" ||
        prGone(ctx, item) ||
        (item.review && !recheckOf(item))
      ) {
        if (item?.reviewerSessionId === session.id) {
          ctx.store.updateItem(item.id, (i) => ({ ...i, reviewerSessionId: null }));
        }
        intents.takeStartHook(session.id);
        return "drop";
      }
    } else if (isIntegrator) {
      if (!item || prGone(ctx, item) || FINISHED_STAGES.includes(item.stage)) {
        if (item?.builderSessionId === session.id) {
          ctx.store.updateItem(item.id, (i) => ({ ...i, builderSessionId: null }));
        }
        intents.takeStartHook(session.id);
        return "drop";
      }
    } else if (isRevert) {
      if (!item || FINISHED_STAGES.includes(item.stage)) {
        intents.takeStartHook(session.id);
        return "drop";
      }
    } else {
      // Builder
      if (!item || item.stage !== "building" || closedIssueOf(ctx, project.id, item)) {
        intents.takeStartHook(session.id);
        return "drop";
      }
    }

    if (!hasSlotFor(ctx, project, session.id)) return "defer";

    const hook = intents.takeStartHook(session.id);
    if (hook) hook(session);
    else defaultAttachStart(ctx, item, session, isReviewer);
    return "admit";
  };

  const admitMessage = (session: Session, messageId: string): FactoryAdmitDecision => {
    const project = findProject(ctx, session.projectId);
    if (!project || project.archivedAt || !isFactoryMode(project.autonomyMode)) {
      intents.takeMessageHook(messageId);
      return "drop";
    }
    const loop = ctx.store.loop(project.id);
    if (!loop) {
      intents.takeMessageHook(messageId);
      return "drop";
    }
    if (project.killSwitch || loop.state === "stopped") return "defer";
    if (!intents.hasMessageHook(messageId)) {
      // After a restart, drop unhooked held outbox messages and let the next tick re-admit cleanly.
      return "drop";
    }

    const isScout =
      session.workKey === SCOUT_WORK_KEY || session.workKey.startsWith(LENS_WORK_KEY_PREFIX);
    const isReviewer = session.workKey.startsWith(REVIEW_WORK_KEY_PREFIX);
    const item = findOwnedItem(ctx, project.id, session.id, isReviewer);
    const isRevert = item?.source === "revert";

    if (!isRevert && !checkLoopActive(ctx, project, loop, isScout)) {
      if (isScout && (loop.state === "draining" || project.autonomyMode !== "dark_factory")) {
        intents.takeMessageHook(messageId);
        return "drop";
      }
      return "defer";
    }
    if (item && (FINISHED_STAGES.includes(item.stage) || (isReviewer && prGone(ctx, item)))) {
      intents.takeMessageHook(messageId);
      return "drop";
    }
    if (!hasSlotFor(ctx, project, session.id)) return "defer";

    const hook = intents.takeMessageHook(messageId);
    hook?.(session);
    return "admit";
  };

  return { admitStart, admitMessage, onReleased };
}

function checkLoopActive(
  ctx: FactoryContext,
  project: Project,
  loop: FactoryLoop,
  isScout: boolean,
): boolean {
  if (loop.state === "paused" || loop.state === "stopped") return false;
  if (loop.state === "draining" && isScout) return false;
  const { usd, tokens } = project.factoryLimits.dailyBudget;
  if (usd !== undefined || tokens !== undefined) {
    const spent = ctx.usage.spendSince(localDay(ctx.now()), project.id);
    if (usd !== undefined && spent.usd >= usd) return false;
    if (tokens !== undefined && spent.tokens >= tokens) return false;
  }
  return true;
}

function hasSlotFor(ctx: FactoryContext, project: Project, sessionId: string): boolean {
  const active = ctx.sessions.activeCount(project.id, sessionId);
  return (
    active < project.factoryLimits.maxConcurrentSessions ||
    freeSlots(active, project.factoryLimits) > 0
  );
}

function findOwnedItem(
  ctx: FactoryContext,
  projectId: string,
  sessionId: string,
  isReviewer: boolean,
): FactoryItem | undefined {
  const items = ctx.store.items(projectId);
  return items.find((i) =>
    isReviewer ? i.reviewerSessionId === sessionId : i.builderSessionId === sessionId,
  );
}

function defaultAttachStart(
  ctx: FactoryContext,
  item: FactoryItem | undefined,
  session: Session,
  isReviewer: boolean,
): void {
  if (!item) return;
  ctx.store.updateItem(item.id, (i) => ({
    ...i,
    ...(isReviewer
      ? { reviewerProvider: session.provider }
      : { builderProvider: session.provider }),
    ...(i.note?.startsWith("Held by budget") ? { note: null } : {}),
  }));
}
