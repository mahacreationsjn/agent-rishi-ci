import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TelegramApprovalStatus, TelegramPairing } from "@agent-rishi/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type RunningServer, startServer } from "../src";
import { type TelegramUpdate, telegramApi } from "../src/services/approval-channels/telegram-api";
import { removeTree } from "./support/remove-tree";

const installToken = "7".repeat(64);
const fakeBotToken = "1234:abcdefghijklmnopqrstuvwxyz123456789";
const route = "/approval-channels/telegram";

describe("Telegram Settings API", () => {
  let server: RunningServer;
  let dir: string;
  const events: TelegramUpdate[] = [];

  const request = (method: string, path: string, body?: unknown, auth = true) =>
    fetch(`${server.url}/api${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(auth ? { authorization: `Bearer ${installToken}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "rishi-telegram-api-"));
    server = await startServer({
      port: 0,
      dataDir: join(dir, "data"),
      token: installToken,
      runner: false,
      checkSetupOnStart: false,
      secrets: "memory",
      telegramApi: {
        username: async () => "test_bot",
        updates: async () => events.splice(0),
        send: async () => {},
        answer: async () => {},
      },
    });
    await server.services.telegram.stop();
  });

  afterAll(async () => {
    await server?.close();
    if (dir) removeTree(dir);
  });

  const status = async () =>
    TelegramApprovalStatus.parse(await (await request("GET", route)).json());

  it("authenticates pairing, validates the token, and disconnects when the token is removed", async () => {
    expect((await request("POST", `${route}/pairing`, {}, false)).status).toBe(401);
    expect(await status()).toEqual({ state: "unconfigured" });
    const secret = "/secrets/telegram.botToken";
    expect((await request("PUT", secret, { value: "invalid" })).status).toBe(400);
    expect((await request("PUT", secret, { value: fakeBotToken })).status).toBe(200);
    expect(await status()).toEqual({ state: "disconnected" });

    const pairing = TelegramPairing.parse(
      await (await request("POST", `${route}/pairing`, {})).json(),
    );
    const code = new URL(pairing.url).searchParams.get("start");
    expect(await status()).toEqual({ state: "pairing", expiresAt: pairing.expiresAt });
    events.push({
      update_id: 1,
      message: { chat: { id: 543, type: "private" }, from: { id: 543 }, text: `/start ${code}` },
    });
    await server.services.telegram.pump();
    expect(await status()).toEqual({ state: "connected" });
    expect((await request("DELETE", secret)).status).toBe(200);
    expect(await status()).toEqual({ state: "unconfigured" });
  });
});

describe("Telegram Bot API transport", () => {
  it("sends protected, plain summary text and hides token-bearing failures", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ok: true, result: {} }));
    const bot = telegramApi(send);
    const signal = new AbortController().signal;
    await bot.send(
      fakeBotToken,
      42,
      "Budget reached",
      [{ text: "Keep stopped", callback_data: "opaque" }],
      signal,
    );
    const [url, init] = send.mock.calls[0] ?? [];
    expect(url).toBe(`https://api.telegram.org/bot${fakeBotToken}/sendMessage`);
    expect(JSON.parse(String(init?.body))).toEqual({
      chat_id: 42,
      text: "Budget reached",
      protect_content: true,
      reply_markup: { inline_keyboard: [[{ text: "Keep stopped", callback_data: "opaque" }]] },
    });
    expect(init).toMatchObject({ method: "POST", redirect: "error" });

    send.mockRejectedValueOnce(new Error(`failed fetching bot${fakeBotToken}`));
    await expect(bot.updates(fakeBotToken, 5, signal)).rejects.toMatchObject({
      message: "Telegram could not be reached.",
    });
    expect(JSON.parse(String(send.mock.calls.at(-1)?.[1]?.body))).toMatchObject({
      offset: 5,
      timeout: 20,
      allowed_updates: ["message", "callback_query"],
    });
  });
});
