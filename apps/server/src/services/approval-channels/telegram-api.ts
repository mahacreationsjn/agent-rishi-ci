import { z } from "zod";

const ORIGIN = "https://api.telegram.org";
export const BOT_TOKEN = /^\d{1,20}:[A-Za-z0-9_-]{20,120}$/;
const user = z.object({ id: z.int().positive(), is_bot: z.boolean().optional() });
const chat = z.object({ id: z.int(), type: z.string() });
const message = z.object({ chat, from: user.optional(), text: z.string().optional() });
const callback = z.object({
  id: z.string(),
  from: user,
  message: z.object({ chat }).optional(),
  data: z.string().optional(),
});
const Update = z.object({
  update_id: z.int().nonnegative(),
  message: message.optional().catch(undefined),
  callback_query: callback.optional().catch(undefined),
});
export type TelegramUpdate = z.infer<typeof Update>;
const Reply = z.object({ ok: z.boolean(), result: z.unknown(), error_code: z.int().optional() });

export interface TelegramButton {
  text: string;
  callback_data: string;
}

export interface TelegramApi {
  username(token: string, signal: AbortSignal): Promise<string>;
  updates(
    token: string,
    offset: number | undefined,
    signal: AbortSignal,
  ): Promise<TelegramUpdate[]>;
  send(
    token: string,
    chatId: number,
    text: string,
    buttons: TelegramButton[],
    signal: AbortSignal,
  ): Promise<void>;
  answer(token: string, callbackId: string, text: string, signal: AbortSignal): Promise<void>;
}

export class TelegramUnavailable extends Error {
  constructor(readonly code: "unavailable" | "bot_in_use" = "unavailable") {
    super(
      code === "bot_in_use"
        ? "A webhook or another process is using this bot."
        : "Telegram could not be reached.",
    );
  }
}

/** The configured bot makes outbound HTTPS requests. No token-bearing URL reaches a log. */
export function telegramApi(fetchImpl: typeof fetch = fetch): TelegramApi {
  async function call(token: string, method: string, body: unknown, signal: AbortSignal) {
    if (!BOT_TOKEN.test(token)) throw new TelegramUnavailable();
    try {
      const response = await fetchImpl(`${ORIGIN}/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(method === "getUpdates" ? 30_000 : 10_000),
        ]),
      });
      const result = Reply.safeParse(await response.json());
      if (response.status === 409 || (result.success && result.data.error_code === 409)) {
        throw new TelegramUnavailable("bot_in_use");
      }
      if (!response.ok || !result.success || !result.data.ok) throw new TelegramUnavailable();
      return result.data.result;
    } catch (error) {
      if (error instanceof TelegramUnavailable) throw error;
      throw new TelegramUnavailable();
    }
  }
  return {
    async username(token, signal) {
      const bot = z
        .object({ username: z.string().regex(/^[A-Za-z0-9_]{1,64}$/) })
        .safeParse(await call(token, "getMe", {}, signal));
      if (!bot.success) throw new TelegramUnavailable();
      return bot.data.username;
    },
    async updates(token, offset, signal) {
      const updates = await call(
        token,
        "getUpdates",
        {
          offset,
          limit: 30,
          timeout: 20,
          allowed_updates: ["message", "callback_query"],
        },
        signal,
      );
      const parsed = z.array(Update).safeParse(updates);
      if (!parsed.success) throw new TelegramUnavailable();
      return parsed.data;
    },
    async send(token, chatId, text, buttons, signal) {
      await call(
        token,
        "sendMessage",
        {
          chat_id: chatId,
          text,
          protect_content: true,
          reply_markup: { inline_keyboard: [buttons] },
        },
        signal,
      );
    },
    async answer(token, callbackId, text, signal) {
      await call(token, "answerCallbackQuery", { callback_query_id: callbackId, text }, signal);
    },
  };
}
