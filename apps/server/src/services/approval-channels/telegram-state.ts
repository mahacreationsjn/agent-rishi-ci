import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { writeJsonFile } from "../../json-file";

export const Action = z.enum(["a", "k", "p"]);
export type Action = z.infer<typeof Action>;
const Ticket = z.strictObject({
  itemId: z.string(),
  revision: z.string(),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  expiresAt: z.int().positive(),
  used: z.boolean(),
});
export type Ticket = z.infer<typeof Ticket>;

const State = z.strictObject({
  version: z.literal(1),
  bot: z.string().optional(),
  offset: z.int().nonnegative().optional(),
  offsetAt: z.int().positive().optional(),
  pairing: z.object({ digest: z.string(), expiresAt: z.int().positive() }).optional(),
  owner: z.object({ userId: z.int().positive(), binding: z.string() }).optional(),
  tickets: z.array(Ticket),
});
export type TelegramState = z.infer<typeof State>;

export const blankState = (): TelegramState => ({ version: 1, tickets: [] });
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const nonce = (bytes = 16) => randomBytes(bytes).toString("base64url");
export const safeEqual = (left: string, right: string) => {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};

export function readTelegramState(path: string): TelegramState {
  if (!existsSync(path)) return blankState();
  try {
    const parsed = State.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (parsed.success) return parsed.data;
  } catch {
    // A damaged state cannot identify the paired owner. The next explicit pairing can replace it.
  }
  return blankState();
}

export function saveTelegramState(path: string, state: TelegramState): void {
  writeJsonFile(path, state, 0o600);
}

/** Compact callback data under the Bot API's 64-byte limit. All identities remain local. */
export function signCallback(
  token: string,
  owner: NonNullable<TelegramState["owner"]>,
  ticket: Ticket,
  action: Action,
): string {
  const message = JSON.stringify([
    "v1",
    owner.binding,
    owner.userId,
    ticket.nonce,
    ticket.itemId,
    ticket.revision,
    ticket.expiresAt,
    action,
  ]);
  const mac = createHmac("sha256", token)
    .update(message)
    .digest()
    .subarray(0, 16)
    .toString("base64url");
  return `v1.${ticket.nonce}.${action}.${mac}`;
}

export function parseCallback(data: string): { nonce: string; action: Action } | undefined {
  const match = /^v1\.([A-Za-z0-9_-]{22})\.([akp])\.[A-Za-z0-9_-]{22}$/.exec(data);
  if (!match?.[1]) return undefined;
  const action = Action.safeParse(match[2]);
  return action.success ? { nonce: match[1], action: action.data } : undefined;
}
