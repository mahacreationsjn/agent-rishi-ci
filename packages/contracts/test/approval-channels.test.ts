import { describe, expect, it } from "vitest";
import { TelegramApprovalStatus, TelegramPairing } from "../src";

describe("Telegram approval channel settings", () => {
  it("round-trips the private pairing link and rejects external destinations and credentials", () => {
    const pairing = {
      url: "https://t.me/my_private_bot?start=abc_XYZ",
      expiresAt: "2026-12-02T01:00:00.000Z",
    };
    expect(TelegramPairing.parse(JSON.parse(JSON.stringify(pairing)))).toEqual(pairing);
    expect(
      TelegramPairing.safeParse({ ...pairing, url: "https://example.test/?start=abc" }).success,
    ).toBe(false);
    expect(TelegramApprovalStatus.safeParse({ state: "connected", token: "private" }).success).toBe(
      false,
    );
  });
});
