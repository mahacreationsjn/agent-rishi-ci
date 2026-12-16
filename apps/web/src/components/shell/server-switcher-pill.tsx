import type {
  AgentRishiDesktopServersApi,
  ServerConnectionKind,
  ServerConnectionRegistry,
  ServerConnectionStatus,
} from "@agent-rishi/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Check, ChevronDown, RefreshCw, Server, Settings2 } from "lucide-react";
import { useEffect } from "react";
import { toast } from "sonner";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { platform } from "@/lib/platform";
import { cn } from "@/lib/utils";

const KIND_LABELS: Record<ServerConnectionKind, string> = {
  local: "Local",
  http: "HTTP",
  ssh: "SSH",
  wsl: "WSL2",
};

function statusDotClass(status: ServerConnectionStatus): string {
  if (status === "connected") return "bg-status-done";
  if (status === "unreachable" || status === "auth_failed") return "bg-destructive";
  return "bg-muted-foreground/60";
}

/**
 * Desktop top-bar Quick Server Switcher (Track A): displays the active Agent Rishi Server
 * pill in the Desktop shell header and lets the user test or switch between Local, HTTP,
 * SSH, and WSL2 connections. Renders nothing in plain browser mode.
 */
export function ServerSwitcherPill({
  serversApi = platform.servers,
}: {
  serversApi?: AgentRishiDesktopServersApi | null;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const registryQuery = useQuery({
    queryKey: ["desktop", "servers"],
    queryFn: () => {
      if (!serversApi) throw new Error("Desktop server switcher unavailable");
      return serversApi.list();
    },
    enabled: Boolean(serversApi),
    retry: false,
  });

  useEffect(() => {
    if (!serversApi) return;
    return serversApi.onChange((next: ServerConnectionRegistry) => {
      queryClient.setQueryData(["desktop", "servers"], next);
    });
  }, [serversApi, queryClient]);

  const switchMutation = useMutation({
    mutationFn: (id: string) => {
      if (!serversApi) throw new Error("Desktop server switcher unavailable");
      return serversApi.switchTo(id);
    },
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ["desktop", "servers"] });
      if (!res.ok) {
        toast.error("Could not switch server", { description: res.error ?? undefined });
      }
    },
  });

  const testMutation = useMutation({
    mutationFn: (id: string) => {
      if (!serversApi) throw new Error("Desktop server switcher unavailable");
      return serversApi.test(id);
    },
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ["desktop", "servers"] });
      if (!res.ok) {
        toast.warning(res.error ?? res.status);
      }
    },
  });

  if (!serversApi) return null;

  const registry = registryQuery.data;
  const connections = registry?.connections ?? [];
  const active =
    connections.find((c) => c.id === registry?.activeConnectionId) ?? connections[0] ?? null;

  if (!active) return null;

  return (
    <div
      data-testid="desktop-server-topbar"
      className="flex h-9 shrink-0 items-center justify-end border-b border-border/60 bg-background/80 px-3 backdrop-blur-xs"
    >
      <DropdownMenu>
        <DropdownMenuTrigger
          type="button"
          data-testid="active-server-pill"
          className="inline-flex h-7 items-center gap-1.5 rounded-full border border-border bg-muted/40 px-2.5 text-[12px] text-foreground transition-colors hover:bg-muted"
        >
          <span
            data-testid="active-server-status-dot"
            className={cn("size-2 rounded-full", statusDotClass(active.status))}
          />
          <Server className="size-3 text-muted-foreground" />
          <span className="max-w-[160px] truncate font-medium">{active.name}</span>
          <span className="rounded bg-background/80 px-1 py-0.5 text-[10px] text-muted-foreground">
            {KIND_LABELS[active.kind]}
          </span>
          <ChevronDown className="size-3 text-muted-foreground" />
        </DropdownMenuTrigger>

        <DropdownMenuContent align="end" className="w-64">
          {connections.map((conn) => {
            const isActive = conn.id === active.id;
            return (
              <DropdownMenuItem
                key={conn.id}
                data-testid={`quick-switch-${conn.id}`}
                onClick={() => {
                  if (!isActive) switchMutation.mutate(conn.id);
                }}
                className="flex items-center justify-between gap-2"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className={cn("size-2 shrink-0 rounded-full", statusDotClass(conn.status))}
                  />
                  <span className="truncate font-medium">{conn.name}</span>
                  <span className="shrink-0 text-[10px] text-muted-foreground">
                    {KIND_LABELS[conn.kind]}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    aria-label={`Test ${conn.name}`}
                    data-testid={`quick-test-${conn.id}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      testMutation.mutate(conn.id);
                    }}
                    className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <RefreshCw className="size-3" />
                  </button>
                  {isActive && <Check className="size-3.5 text-primary" />}
                </div>
              </DropdownMenuItem>
            );
          })}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            data-testid="quick-manage-servers"
            onClick={() => void navigate({ to: "/settings" })}
            className="flex items-center gap-2 text-muted-foreground"
          >
            <Settings2 className="size-3.5" />
            <span>Manage servers...</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
