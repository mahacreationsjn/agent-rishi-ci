import {
  type InboxItem,
  type TelegramApprovalStatus,
  TelegramPairing,
} from "@agent-rishi/contracts";
import { ServiceError } from "../errors";
import type { ApprovalOffer } from "./offers";
import {
  BOT_TOKEN,
  type TelegramApi,
  TelegramUnavailable,
  type TelegramUpdate,
} from "./telegram-api";
import {
  blankState,
  digest,
  nonce,
  parseCallback,
  readTelegramState,
  safeEqual,
  saveTelegramState,
  signCallback,
  type TelegramState,
} from "./telegram-state";

const PAIRING_MS = 5 * 60_000;
const APPROVAL_MS = 10 * 60_000;
const RETRY_MS = 10_000;
// Telegram may choose a different update sequence after a week without an update.
const OFFSET_MAX_AGE_MS = 6 * 24 * 60 * 60_000;
const SEND_BATCH = 5;
const STALE = "This decision is no longer available. Open the Inbox.";

export interface TelegramApprovalDeps {
  file: string;
  api: TelegramApi;
  token(): Promise<string | null>;
  openItems(): InboxItem[];
  find(id: string): InboxItem | undefined;
  offer(item: InboxItem): ApprovalOffer | undefined;
  now?: () => number;
}

export class TelegramApprovals {
  private state: TelegramState;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private active: { task: Promise<void>; abort: AbortController } | undefined;
  private started = false;
  private epoch = 0;
  private error: TelegramApprovalStatus["error"];
  private readonly now: () => number;

  constructor(private readonly deps: TelegramApprovalDeps) {
    this.state = readTelegramState(deps.file);
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    this.started = true;
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.started = false;
    clearTimeout(this.timer);
    this.active?.abort.abort();
    await this.active?.task;
  }

  async status(): Promise<TelegramApprovalStatus> {
    const token = await this.readToken();
    if (!token) return { state: "unconfigured" };
    const state = this.state;
    if (state.bot !== digest(token)) return { state: "disconnected" };
    const error = this.error;
    if (state.owner) return { state: "connected", ...(error ? { error } : {}) };
    if (state.pairing && state.pairing.expiresAt > this.now()) {
      return {
        state: "pairing",
        expiresAt: iso(state.pairing.expiresAt),
        ...(error ? { error } : {}),
      };
    }
    return { state: "disconnected" };
  }

  async beginPairing(): Promise<TelegramPairing> {
    const epoch = ++this.epoch;
    const token = await this.readToken();
    if (!token)
      throw new ServiceError(
        409,
        "telegram_token_missing",
        "Add a valid Telegram bot token first.",
      );
    const abort = new AbortController();
    let username: string;
    try {
      username = await this.deps.api.username(token, abort.signal);
    } catch {
      throw new ServiceError(
        502,
        "telegram_unavailable",
        "Could not verify the Telegram bot token.",
      );
    }
    if (epoch !== this.epoch) {
      throw new ServiceError(
        409,
        "telegram_pairing_changed",
        "Telegram settings changed. Start pairing again.",
      );
    }
    const code = nonce(24);
    const expiresAt = this.now() + PAIRING_MS;
    const link = TelegramPairing.parse({
      url: `https://t.me/${username}?start=${code}`,
      expiresAt: iso(expiresAt),
    });
    const bot = digest(token);
    const sameBot = this.state.bot === bot;
    const offset = sameBot ? this.state.offset : undefined;
    const offsetAt = sameBot ? this.state.offsetAt : undefined;
    this.replace({
      ...blankState(),
      bot,
      offset,
      offsetAt,
      pairing: { digest: digest(code), expiresAt },
    });
    return link;
  }

  disconnect(): TelegramApprovalStatus {
    this.epoch++;
    if (this.state.bot) this.replace(blankState());
    return { state: "disconnected" };
  }

  /** One poll plus its outbound summaries. Aborted polls never mutate a replacement pairing. */
  pump(): Promise<void> {
    if (this.active) return this.active.task;
    if (!this.state.owner && !this.state.pairing) return Promise.resolve();
    const abort = new AbortController();
    let delay = 250;
    const task = this.cycle(abort.signal)
      .catch((error: unknown) => {
        if (abort.signal.aborted) return;
        this.error = error instanceof TelegramUnavailable ? error.code : "unavailable";
        delay = RETRY_MS;
      })
      .finally(() => {
        this.active = undefined;
        this.schedule(abort.signal.aborted ? 0 : delay);
      });
    this.active = { task, abort };
    return task;
  }

  private async cycle(signal: AbortSignal): Promise<void> {
    const token = await this.readToken();
    if (signal.aborted) return;
    if (!token || this.state.bot !== digest(token)) {
      this.save(blankState());
      return;
    }
    const pairing = this.state.pairing;
    if (pairing && pairing.expiresAt <= this.now()) {
      this.save({ ...this.state, pairing: undefined });
    }
    if (!this.state.pairing && !this.state.owner) return;
    let offset =
      this.state.offsetAt !== undefined && this.now() - this.state.offsetAt < OFFSET_MAX_AGE_MS
        ? this.state.offset
        : undefined;
    const updates = await this.deps.api.updates(token, offset, signal);
    if (signal.aborted) return;
    for (const update of updates.sort((a, b) => a.update_id - b.update_id)) {
      if (signal.aborted) return;
      if (offset !== undefined && update.update_id < offset) continue;
      await this.onUpdate(token, update, signal);
      if (signal.aborted) return;
      offset = update.update_id + 1;
      this.save({ ...this.state, offset, offsetAt: this.now() });
    }
    if (this.state.owner && !signal.aborted) await this.postOffers(token, signal);
    if (!signal.aborted) this.error = undefined;
  }

  private async onUpdate(
    token: string,
    update: TelegramUpdate,
    signal: AbortSignal,
  ): Promise<void> {
    const message = update.message;
    const pairing = this.state.pairing;
    const from = message?.from;
    if (pairing && message && from && privateOwner(message.chat, from)) {
      const code = /^\/start ([A-Za-z0-9_-]{32})$/.exec(message.text ?? "")?.[1];
      if (code && pairing.expiresAt > this.now() && safeEqual(digest(code), pairing.digest)) {
        this.save({
          ...this.state,
          pairing: undefined,
          owner: { userId: from.id, binding: nonce() },
          tickets: [],
        });
      }
    }
    const query = update.callback_query;
    const owner = this.state.owner;
    if (
      !query?.message ||
      !query.data ||
      !owner ||
      owner.userId !== query.from.id ||
      !privateOwner(query.message.chat, query.from)
    )
      return;

    const reply = this.consume(token, owner, query.data);
    // Only the note on the phone. Telegram refuses it for a tap made while this server was off,
    // and failing here would fetch that tap again forever, ahead of everything after it.
    await this.deps.api.answer(token, query.id, reply, signal).catch(() => {});
  }

  private consume(token: string, owner: NonNullable<TelegramState["owner"]>, data: string): string {
    const parsed = parseCallback(data);
    const ticket = parsed && this.state.tickets.find((entry) => entry.nonce === parsed.nonce);
    if (
      !parsed ||
      !ticket ||
      ticket.used ||
      ticket.expiresAt <= this.now() ||
      !safeEqual(signCallback(token, owner, ticket, parsed.action), data)
    )
      return STALE;

    const item = this.deps.find(ticket.itemId);
    const offer = item && this.deps.offer(item);
    if (
      !offer ||
      offer.revision !== ticket.revision ||
      !offer.buttons.some((button) => button.code === parsed.action)
    )
      return STALE;

    // The claim survives a crash and applies to all buttons of this revision.
    this.save({
      ...this.state,
      tickets: this.state.tickets.map((entry) =>
        entry.nonce === ticket.nonce ? { ...entry, used: true } : entry,
      ),
    });
    try {
      offer.decide(parsed.action);
      return "Decision recorded.";
    } catch {
      return STALE;
    }
  }

  private async postOffers(token: string, signal: AbortSignal): Promise<void> {
    const owner = this.state.owner;
    if (!owner) return;
    const tickets = this.state.tickets.filter(
      (entry) => this.deps.find(entry.itemId)?.status === "open",
    );
    if (tickets.length !== this.state.tickets.length) this.save({ ...this.state, tickets });
    let sent = 0;
    for (const item of this.deps.openItems()) {
      if (signal.aborted || sent >= SEND_BATCH) return;
      const offer = this.deps.offer(item);
      if (
        !offer ||
        this.state.tickets.some(
          (entry) => entry.itemId === item.id && entry.revision === offer.revision,
        )
      )
        continue;

      const ticket = {
        itemId: item.id,
        revision: offer.revision,
        nonce: nonce(),
        expiresAt: this.now() + APPROVAL_MS,
        used: false,
      };
      // Record first so an uncertain send does not generate duplicate Telegram notifications.
      this.save({
        ...this.state,
        tickets: [...this.state.tickets.filter((old) => old.itemId !== item.id), ticket],
      });
      sent++;
      await this.deps.api.send(
        token,
        owner.userId,
        offer.text,
        offer.buttons.map((button) => ({
          text: button.label,
          callback_data: signCallback(token, owner, ticket, button.code),
        })),
        signal,
      );
    }
  }

  private schedule(delay: number): void {
    clearTimeout(this.timer);
    if (this.started && !this.active && (this.state.pairing || this.state.owner)) {
      this.timer = setTimeout(() => void this.pump(), delay).unref();
    }
  }

  private replace(state: TelegramState): void {
    this.save(state);
    this.error = undefined;
    this.active?.abort.abort();
    this.schedule(0);
  }

  private save(state: TelegramState): void {
    saveTelegramState(this.deps.file, state);
    this.state = state;
  }

  private async readToken(): Promise<string | null> {
    const token = (await this.deps.token())?.trim();
    return token && BOT_TOKEN.test(token) ? token : null;
  }
}

function privateOwner(chat: { id: number; type: string }, from: { id: number; is_bot?: boolean }) {
  return chat.type === "private" && chat.id === from.id && !from.is_bot;
}

const iso = (time: number) => new Date(time).toISOString();
