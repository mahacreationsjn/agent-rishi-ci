import type { TelegramApprovalStatus } from "@agent-rishi/contracts";
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TelegramApprovalSettings } from "@/components/settings/telegram-approval-settings";
import { createMockClient } from "@/lib/api/mock";
import { platform } from "@/lib/platform";
import { renderWithClient } from "./utils";

describe("Telegram approval settings", () => {
  it("opens the private pairing link on click and clears it on disconnect", async () => {
    const client = createMockClient();
    const link = {
      url: "https://t.me/unit_bot?start=abc",
      expiresAt: "2026-12-02T03:00:00.000Z",
    };
    let status: TelegramApprovalStatus = { state: "disconnected" };
    client.approvalChannels.telegram = async () => status;
    client.approvalChannels.beginTelegramPairing = async () => {
      status = { state: "pairing", expiresAt: link.expiresAt };
      return link;
    };
    client.approvalChannels.disconnectTelegram = async () => {
      status = { state: "disconnected" };
      return status;
    };
    const open = vi.spyOn(platform, "openExternal").mockImplementation(() => {});
    try {
      renderWithClient(<TelegramApprovalSettings />, client);
      fireEvent.click(await screen.findByRole("button", { name: "Pair Telegram" }));
      const openTelegram = await screen.findByRole("button", { name: "Open Telegram" });
      expect(open).not.toHaveBeenCalled();
      fireEvent.click(openTelegram);
      expect(open).toHaveBeenCalledExactlyOnceWith(link.url);
      fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
      await screen.findByRole("button", { name: "Pair Telegram" });
      expect(screen.queryByRole("button", { name: "Open Telegram" })).toBeNull();
    } finally {
      open.mockRestore();
    }
  });
});
