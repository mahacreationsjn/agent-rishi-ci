import type { TelegramApprovalStatus, TelegramPairing } from "@agent-rishi/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useClient } from "@/lib/api";
import { platform } from "@/lib/platform";
import { SecretField } from "./secret-field";
import { SettingRow, SettingsSection } from "./settings-ui";

const key = ["approval-channels", "telegram"] as const;
const STATUS: Record<TelegramApprovalStatus["state"], string> = {
  unconfigured: "Add a bot token to start pairing.",
  disconnected: "Ready to pair a private Telegram chat.",
  pairing: "Waiting for you to tap Start in Telegram.",
  connected: "Connected to your private Telegram chat.",
};
const ERRORS: Record<NonNullable<TelegramApprovalStatus["error"]>, string> = {
  unavailable: "Telegram is temporarily unavailable.",
  bot_in_use: "This bot has a webhook or is polling from another app. Use a dedicated bot.",
};

export function TelegramApprovalSettings() {
  const client = useClient();
  const queryClient = useQueryClient();
  const [link, setLink] = useState<TelegramPairing | null>(null);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: key });
  const status = useQuery({
    queryKey: key,
    queryFn: () => client.approvalChannels.telegram(),
    refetchInterval: (query) =>
      query.state.data?.state === "pairing"
        ? 1_200
        : query.state.data?.state === "connected"
          ? 15_000
          : false,
  });
  const pairing = useMutation({
    mutationFn: () => client.approvalChannels.beginTelegramPairing(),
    onSuccess: (reply) => {
      setLink(reply);
      refresh();
    },
    onError: (error) => toast.error(error.message),
  });
  const disconnect = useMutation({
    mutationFn: () => client.approvalChannels.disconnectTelegram(),
    onSuccess: () => {
      setLink(null);
      refresh();
    },
    onError: (error) => toast.error(error.message),
  });
  const state = status.data?.state;
  const serverError = status.data?.error;
  const waiting = pairing.isPending || disconnect.isPending;
  const openLink = state === "pairing" && link?.expiresAt === status.data?.expiresAt ? link : null;
  return (
    <SettingsSection
      title="Telegram approvals"
      description="Receive budget stop decisions and Planning Team approvals in a paired private chat."
    >
      <SettingRow label="Telegram bot token">
        <SecretField
          secret="telegram.botToken"
          label="Telegram bot token"
          onChange={() => {
            setLink(null);
            refresh();
          }}
        />
      </SettingRow>
      <SettingRow label="Private chat" help={state ? STATUS[state] : undefined}>
        <div className="flex flex-wrap gap-2">
          {(state === "disconnected" || state === "pairing") && (
            <Button variant="outline" size="sm" disabled={waiting} onClick={() => pairing.mutate()}>
              {state === "pairing" ? "Restart pairing" : "Pair Telegram"}
            </Button>
          )}
          {openLink && (
            <Button
              size="sm"
              disabled={waiting}
              onClick={() => platform.openExternal(openLink.url)}
            >
              Open Telegram
            </Button>
          )}
          {(state === "connected" || state === "pairing") && (
            <Button
              variant="ghost"
              size="sm"
              disabled={waiting}
              onClick={() => disconnect.mutate()}
            >
              Disconnect
            </Button>
          )}
        </div>
      </SettingRow>
      {(serverError || status.isError) && (
        <p role="status" className="px-4 py-2 text-xs text-muted-foreground">
          {serverError ? ERRORS[serverError] : status.error?.message}
        </p>
      )}
    </SettingsSection>
  );
}
