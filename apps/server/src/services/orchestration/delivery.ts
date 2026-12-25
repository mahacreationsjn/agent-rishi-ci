import type {
  AgentEventOf,
  Notice,
  RawEventEnvelope,
  Session,
  UserInput,
} from "@agent-rishi/contracts";
import { NoticeBatchData } from "@agent-rishi/contracts";
import { and, eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { items } from "../../db/schema";
import { errorMessage } from "../errors";
import type { ChatMemory } from "../memory/chat-memory";
import type { DecoratedInput } from "../sessions/input-decorator";
import type { NoticeCards } from "./cards";
import { renderNotices } from "./digest";
import { isMessage, noticeFacts, renderNoticeFacts } from "./notice-facts";
import type { NoticeStore } from "./notices";
import { ownWords } from "./turn-text";
import type { WakeScheduler } from "./wake-scheduler";

export interface NoticeDeliveryDeps {
  db: Db;
  notices: NoticeStore;
  cards: NoticeCards;
  wakes: Pick<WakeScheduler, "request">;
  /** The status digest for a role session's next turn. */
  digestFor: (session: Session, userLed: boolean) => string;
  /** What the turn gets from the memory (§8.5). */
  memory?: Pick<ChatMemory, "forTurn">;
  projectName: (id: string) => string;
  session: (id: string) => Session | undefined;
  /** The projects whose PMs may be woken (not archived). */
  projectIds: () => string[];
  /**
   * Waits before waking a role session again after a turn that carried notices failed, one
   * per attempt (default 30 s, 2 min, 10 min). After the last, the notices wait for the
   * session's next message or notice.
   */
  retryDelaysMs?: number[];
  log?: (message: string) => void;
}

/** Whose turn an input starts. */
export interface TurnSender {
  /** The user's own message, or one passed on from it: what the turn does, they asked for. */
  userLed: boolean;
  /** An automation's run, whose text can come from people on GitHub. */
  outside: boolean;
}

/** Whether the turn a notice is part of has the role read what people on GitHub wrote. */
function aboutOutsiders(n: Notice): boolean {
  switch (n.type) {
    case "issue.opened":
    case "review.submitted":
      return true;
    case "pr.opened":
    case "pr.checks_failed":
    case "pr.checks_passed":
    case "pr.merged":
      return n.data.sessionId === null;
    default:
      return false;
  }
}

/** Whether a stored notice should wake its target (older notices didn't record it). */
export function wakesTarget(n: Notice): boolean {
  if (n.wake !== undefined) return n.wake;
  return !(n.type === "pm.message" && n.data.informational);
}

const keyOf = (session: Session) =>
  session.role === "pm" ? `pm:${session.projectId}` : "orchestrator";

/**
 * Getting notices to the orchestrator and the PMs (§8.2) reliably:
 *
 * - a turn's notices count as delivered only once the runner took the turn; until then they
 *   are claimed, so a message sent meanwhile doesn't carry them twice;
 * - on start, targets with wake-worthy notices still undelivered (a restart cut the wake off)
 *   are woken again;
 * - when a role session's turn that carried notices fails (an overloaded model, say), the
 *   notices go back to undelivered and the session is woken again a few times, backing off.
 *   After that their text is left out, and a turn that still fails gives them up, so nothing
 *   an agent wrote can keep every later turn from finishing;
 * - a turn the user's own message starts carries what happened, never what others wrote, and
 *   messages to the role wait for a turn of their own: the user's authority is for their words.
 */
export class NoticeDelivery {
  private readonly claimed = new Set<string>();
  private readonly failures = new Map<string, number>();
  /** Notices that every retry failed with: carried once more, without their text. */
  private readonly suspects = new Set<string>();
  /** Sessions whose last turn left messages for the next one. */
  private readonly keptBack = new Set<string>();
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(private readonly deps: NoticeDeliveryDeps) {}

  /** Prepend the status digest, the memory and the undelivered notices to a role session's input (§8.4). */
  decorate(
    session: Session,
    input: UserInput,
    sender: TurnSender = { userLed: false, outside: false },
  ): DecoratedInput {
    if (session.role === "agent") return { input };
    try {
      const parts = [this.deps.digestFor(session, sender.userLed)];
      const undelivered = this.deps.notices
        .undelivered(
          session.role === "pm" ? "pm" : "orchestrator",
          session.role === "pm" ? session.projectId : null,
        )
        .filter((n) => !this.claimed.has(n.id));
      const pending = sender.userLed ? undelivered.filter((n) => !isMessage(n)) : undelivered;
      const kept = undelivered.length - pending.length;
      if (kept > 0) this.keptBack.add(session.id);
      const updates = sender.userLed
        ? renderNoticeFacts(pending, this.deps.projectName, kept)
        : pending.length > 0
          ? renderNotices(pending, this.deps.projectName, (n) =>
              this.suspects.has(n.id) ? noticeFacts(n, true) : undefined,
            )
          : "";
      const about = [ownWords(input.text), ...updates.split("\n").slice(2, -1)].join("\n");
      const outside = !sender.userLed && (sender.outside || pending.some(aboutOutsiders));
      const memory = this.deps.memory?.forTurn(session, about, { outside });
      parts.push(...[memory?.text ?? "", updates].filter(Boolean));
      parts.push(input.text);
      const ids = pending.map((n) => n.id);
      for (const id of ids) this.claimed.add(id);
      if (pending.length > 0) this.deps.cards.add(session.id, pending);
      const release = () => {
        for (const id of ids) this.claimed.delete(id);
      };
      return {
        input: { ...input, text: parts.join("\n\n") },
        delivered: () => {
          release();
          memory?.delivered();
          this.deps.notices.markDelivered(ids);
        },
        failed: () => {
          release();
          this.deps.cards.remove(session.id, ids);
        },
      };
    } catch (error) {
      this.deps.log?.(`orchestration digest: ${errorMessage(error)}`);
      return { input };
    }
  }

  /** Wake every target whose wake-worthy notices are still undelivered (server start). */
  rearm(): void {
    if (this.deps.notices.undelivered("orchestrator", null).some(wakesTarget)) {
      this.deps.wakes.request("orchestrator");
    }
    for (const id of this.deps.projectIds()) {
      if (this.deps.notices.undelivered("pm", id).some(wakesTarget)) {
        this.deps.wakes.request(`pm:${id}`);
      }
    }
  }

  /** Follow role sessions' root turns: a failed one returns its notices and retries. */
  onEvents(events: RawEventEnvelope[]): void {
    for (const e of events) {
      if (e.type !== "agent.turn.completed" && e.type !== "agent.turn.failed") continue;
      const session = e.sessionId ? this.deps.session(e.sessionId) : undefined;
      if (!session || session.role === "agent") continue;
      const event = e.payload as AgentEventOf<"turn.completed">;
      if (session.rootThreadId && session.rootThreadId !== event.threadId) continue;
      if (e.type === "agent.turn.completed") {
        this.failures.delete(session.id);
        if (this.suspects.size > 0) {
          for (const id of this.carried(session.id, event.turnId)) this.suspects.delete(id);
        }
        this.wakeForKept(session);
        continue;
      }
      this.turnFailed(session, event.turnId);
    }
  }

  dispose(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  /** The messages a turn of the user's left behind get their own, once it is over. */
  private wakeForKept(session: Session): void {
    if (!this.keptBack.delete(session.id)) return;
    const [target, projectId] =
      session.role === "pm"
        ? (["pm", session.projectId] as const)
        : (["orchestrator", null] as const);
    if (this.deps.notices.undelivered(target, projectId).some(wakesTarget)) {
      this.deps.wakes.request(keyOf(session));
    }
  }

  private turnFailed(session: Session, turnId: string): void {
    const all = this.carried(session.id, turnId);
    // Failed without their text too: they are given up (the session's transcript shows them).
    const givenUp = all.filter((id) => this.suspects.delete(id));
    const carried = all.filter((id) => !givenUp.includes(id));
    if (carried.length === 0) return;
    this.deps.notices.markReturned(carried);
    const attempt = (this.failures.get(session.id) ?? 0) + 1;
    this.failures.set(session.id, attempt);
    const delays = this.deps.retryDelaysMs ?? [30_000, 2 * 60_000, 10 * 60_000];
    const delay = delays[attempt - 1];
    if (delay === undefined) {
      for (const id of carried) this.suspects.add(id);
      this.deps.log?.(
        `orchestration: ${keyOf(session)} keeps failing; its updates wait for its next message, without their text`,
      );
      return;
    }
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.deps.wakes.request(keyOf(session));
    }, delay);
    timer.unref?.();
    this.timers.add(timer);
  }

  /** Ids of the notices a turn carried (its batch of cards). */
  private carried(sessionId: string, turnId: string): string[] {
    const row = this.deps.db
      .select()
      .from(items)
      .where(
        and(
          eq(items.sessionId, sessionId),
          eq(items.turnId, turnId),
          eq(items.id, `notices-${turnId}`),
        ),
      )
      .get();
    if (row?.data.kind !== "notice") return [];
    const batch = NoticeBatchData.safeParse(row.data.data);
    return batch.success ? batch.data.notices.map((n) => n.id) : [];
  }
}
