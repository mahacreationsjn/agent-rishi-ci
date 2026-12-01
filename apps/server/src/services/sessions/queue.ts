import {
  type ProviderInfo,
  type QueuedMessage,
  queueItemKind,
  type SendQueuedNowResponse,
} from "@agent-rishi/contracts";
import { badRequest, conflict, notFound } from "../errors";
import { type ArtifactLookup, clientInput } from "./client-items";
import type { Outbox } from "./outbox";
import type { SessionRepo } from "./repo";
import type { SessionService } from "./session-service";

export interface QueueServiceDeps {
  outbox: Outbox;
  repo: SessionRepo;
  sessions: SessionService;
  artifacts: ArtifactLookup;
  /** The providers loaded by the runner that hosts this session. */
  providers: (sessionId: string) => ProviderInfo[];
  /** Called after a queued item is deleted (may unblock items behind it or update held counts). */
  onChanged?: () => void;
}

const BUSY = new Set(["running", "waiting"]);

/**
 * The queued-message tray (`/api/sessions/:id/queue`): list, edit, delete and send-now.
 * Delivery claims a message synchronously. An edit or delete that loses the race gets 409.
 */
export class QueueService {
  constructor(private readonly deps: QueueServiceDeps) {}

  /** A session's queued messages as the browser sees them, next first. */
  list(sessionId: string): QueuedMessage[] {
    this.deps.repo.get(sessionId);
    return this.deps.outbox.list(sessionId).map((m) => this.present(m));
  }

  edit(sessionId: string, messageId: string, text: string): QueuedMessage {
    const message = this.require(sessionId, messageId);
    if (queueItemKind(message) === "compact") {
      throw badRequest("A held compaction has no text to edit", "cannot_edit_compaction");
    }
    if (!text.trim() && message.input.attachments.length === 0) {
      throw badRequest("A queued message needs text or an attachment", "empty_message");
    }
    return this.present(this.deps.outbox.edit(message, text));
  }

  delete(sessionId: string, messageId: string): void {
    this.deps.outbox.remove(this.require(sessionId, messageId), "deleted");
    this.deps.onChanged?.();
  }

  /**
   * Steer the running turn with a queued message, ahead of its place. Only a running turn
   * can take it (409 `no_turn` otherwise; the queue sends it next, in order), and only on a
   * provider that can steer. The message stays durable until the runner accepts it.
   */
  async sendNow(sessionId: string, messageId: string): Promise<SendQueuedNowResponse> {
    const message = this.require(sessionId, messageId);
    if (message.from === "factory" && message.input.factoryIntent) {
      throw conflict("The factory will readmit this message", "factory_admission");
    }
    if (message.from === "automation" && message.input.automationIntent) {
      throw conflict("The automation will readmit this message", "automation_admission");
    }
    if (message.input.continuation) {
      throw conflict("This continuation needs a new turn", "continuation_admission");
    }
    if (queueItemKind(message) === "compact") {
      throw conflict("A compaction cannot steer a running turn", "compacting");
    }
    const session = this.deps.repo.get(sessionId);
    if (!BUSY.has(session.status)) {
      // Nudge delivery so an idle session with a waiting queue sends its next message, in order.
      void this.deps.sessions.flushOutbox(sessionId).catch(() => undefined);
      throw conflict("No turn is running: the queue sends this message next", "no_turn");
    }
    const canSteer = this.deps.providers(sessionId).find((p) => p.id === session.provider)
      ?.capabilities.steer;
    if (!canSteer) throw conflict("This provider cannot steer a running turn", "unsupported");
    const hasClaims = typeof this.deps.sessions.tryClaim === "function";
    const releaseClaim = hasClaims ? this.deps.sessions.tryClaim(sessionId, message.id) : () => {};
    if (!releaseClaim) {
      throw conflict("This message is being delivered", "delivery_in_progress");
    }
    this.deps.outbox.claim(message);
    try {
      const result = await this.deps.sessions.steer(
        sessionId,
        message.input,
        message.from,
        message,
      );
      if (result.status === "queued") {
        if (result.heldBy?.length) {
          this.deps.outbox.setHold(sessionId, message.id, {
            heldBy: result.heldBy,
            uncertain: false,
          });
          this.deps.onChanged?.();
        }
        return { status: "queued", ...(result.heldBy ? { heldBy: result.heldBy } : {}) };
      }
      if (this.deps.outbox.get(sessionId, message.id)) this.deps.outbox.remove(message, "sent");
      this.deps.onChanged?.();
      return { status: "steered" };
    } catch (error) {
      if (!this.deps.outbox.get(sessionId, message.id)) return { status: "steered" };
      throw error;
    } finally {
      this.deps.outbox.release(message);
      releaseClaim();
      void this.deps.sessions.flushOutbox(sessionId).catch(() => undefined);
    }
  }

  /** The queued message, or 409 `already_sent` / 404 when it is no longer queued. */
  private require(sessionId: string, messageId: string): QueuedMessage {
    this.deps.repo.get(sessionId);
    const message = this.deps.outbox.get(sessionId, messageId);
    if (
      message &&
      (this.deps.outbox.isInFlight(messageId) ||
        this.deps.sessions.isClaimed?.(sessionId, messageId))
    ) {
      throw conflict("This message is being delivered", "delivery_in_progress");
    }
    if (message) return message;
    const reason = this.deps.outbox.dequeuedReason(sessionId, messageId);
    if (reason === "sent") throw conflict("This message was already sent", "already_sent");
    if (reason) throw conflict("This message is no longer queued", "no_longer_queued");
    throw notFound("No such queued message", "queued_message_not_found");
  }

  private present(message: QueuedMessage): QueuedMessage {
    return { ...message, input: clientInput(message.input, this.deps.artifacts) };
  }
}
