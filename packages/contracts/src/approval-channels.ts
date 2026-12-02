import { z } from "zod";
import { Timestamp } from "./common";

/** Local Settings only. Bot credentials and Telegram user identifiers stay on the server. */
export const TelegramApprovalStatus = z.strictObject({
  state: z.enum(["unconfigured", "disconnected", "pairing", "connected"]),
  expiresAt: Timestamp.optional(),
  error: z.enum(["unavailable", "bot_in_use"]).optional(),
});
export type TelegramApprovalStatus = z.infer<typeof TelegramApprovalStatus>;

export const TelegramPairing = z.strictObject({
  url: z.string().regex(/^https:\/\/t\.me\/[A-Za-z0-9_]+\?start=[A-Za-z0-9_-]+$/),
  expiresAt: Timestamp,
});
export type TelegramPairing = z.infer<typeof TelegramPairing>;
