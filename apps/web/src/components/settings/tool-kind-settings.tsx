import {
  ACTION_KIND_LABELS,
  ActionKind,
  changeToolKinds,
  EVERY_TOOL,
  OWN_MCP_SERVER,
  type Snapshot,
  type ToolKindChange,
  ToolKindRule,
  toolKindRules,
} from "@agent-rishi/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useClient } from "@/lib/api";
import { snapshotKey, useSnapshot, useSnapshotData } from "@/lib/queries";
import { SettingRow, SettingsSection, useSettings } from "./settings-ui";

/** How a kind reads in a sentence: "money", "an outbound message". */
const kindName = (kind: ActionKind) => ACTION_KIND_LABELS[kind];

/** What a rule's tool reads as. */
export const toolLabel = (tool: string) => (tool === EVERY_TOOL ? "every tool" : tool);

/**
 * Why a new rule can't be added, or null: the server's own checks (`ToolKindRule`, and each
 * server and tool once, at most 500), in words.
 */
export function ruleProblem(
  rules: readonly ToolKindRule[],
  rule: { server: string; tool: string },
): string | null {
  const server = rule.server.trim();
  const tool = rule.tool.trim();
  if (!server || !tool) return "Name the MCP server and a tool (or * for every tool).";
  if (server === OWN_MCP_SERVER) return "Agent Rishi's own tools can't be given a kind.";
  if (server.length > 200 || tool.length > 200) return "Names are at most 200 characters.";
  if (!ToolKindRule.safeParse({ server, tool, kind: "money" }).success) {
    return "That isn't a server and tool name.";
  }
  if (rules.some((r) => r.server === server && r.tool === tool)) {
    return `${server}: ${toolLabel(tool)} already has a kind.`;
  }
  if (rules.length >= 500) return "At most 500 declarations.";
  return null;
}

/**
 * Settings › Autonomy › Actions only you approve (`docs/foundation.md` §7): the owner's
 * declarations of what MCP tools do. A call to a declared tool asks the owner at every
 * permission level, Full included, one call at a time; providers that can't make it ask run
 * nothing while any are declared.
 */
export function ToolKindSettings() {
  const client = useClient();
  const queryClient = useQueryClient();
  const { settings } = useSettings();
  const rules = toolKindRules(settings.policy.toolKinds);
  const providers = useSnapshotData((s) => s.runner.providers, []);
  const enforcing = providers.filter((p) => p.capabilities.toolKinds).map((p) => p.displayName);
  const stopped = providers.filter((p) => !p.capabilities.toolKinds).map((p) => p.displayName);
  // The MCP servers the agent CLIs have, as names to pick from (any name can be typed).
  const servers = useQuery({
    queryKey: ["agent-config-mcp", null],
    queryFn: () => client.agentConfig.listMcp(null),
  });
  const names = [...new Set((servers.data?.servers ?? []).map((s) => s.name))]
    .filter((n) => n !== OWN_MCP_SERVER)
    .sort();
  const [server, setServer] = useState("");
  const [tool, setTool] = useState("");
  const [kind, setKind] = useState<ActionKind>("money");
  const setRules = (next: unknown[]) =>
    queryClient.setQueryData<Snapshot>(snapshotKey, (s) =>
      s
        ? { ...s, settings: { ...s.settings, policy: { ...s.settings.policy, toolKinds: next } } }
        : s,
    );
  // One change at a time (the buttons wait), made by the server on the list as it is stored, so
  // two editors never save over each other. Shown at once; the settings event that follows is
  // the list as saved, and a refused change reloads it.
  const saving = useMutation({
    mutationFn: (change: ToolKindChange) => client.changeToolKinds(change),
    onMutate: (change) => {
      try {
        setRules(changeToolKinds(settings.policy.toolKinds, change));
      } catch {
        // The server says why.
      }
    },
    onError: (e) => {
      void queryClient.invalidateQueries({ queryKey: snapshotKey });
      toast.error("Not saved", { description: e.message });
    },
  });
  // Nothing is edited before the saved declarations have loaded: an edit on the empty defaults
  // shown meanwhile would save over them.
  const loaded = useSnapshot().isSuccess;
  const busy = saving.isPending || !loaded;
  const problem = server || tool ? ruleProblem(rules, { server, tool }) : null;
  const add = () => {
    if (ruleProblem(rules, { server, tool })) return;
    // The draft stays until the server took it, so a refusal can be corrected.
    saving.mutate(
      { add: { server: server.trim(), tool: tool.trim(), kind } },
      {
        onSuccess: () => {
          setServer("");
          setTool("");
        },
      },
    );
  };
  return (
    <SettingsSection
      title="Actions only you approve"
      description="Declare what an MCP tool does. A call to a declared tool asks you at every permission level, Full included, offers only Allow once or Deny, and can't be approved by a project manager or for the whole session."
    >
      <SettingRow
        label="Declared tools"
        help={
          enforcing.length || stopped.length
            ? `Asks you first: ${enforcing.join(", ") || "none"}.${stopped.length ? ` While any are declared, ${stopped.join(", ")} ${stopped.length === 1 ? "can't make them ask, so it runs" : "can't make them ask, so they run"} no sessions, turns or utility jobs.` : ""}`
            : "Providers that can't make a declared tool ask run no sessions while any are declared."
        }
        stacked
      >
        <div className="w-full space-y-1" data-testid="tool-kinds">
          {!loaded ? (
            <div className="text-2xs text-muted-foreground">Loading the declared tools…</div>
          ) : (
            rules.length === 0 && (
              <div className="text-2xs text-muted-foreground">
                None declared: MCP tools follow your permission level, as before.
              </div>
            )
          )}
          {rules.map((r) => (
            <div
              key={`${r.server}\n${r.tool}`}
              className="flex items-center gap-1.5"
              data-testid="tool-kind"
            >
              <span className="min-w-0 flex-1 truncate font-mono text-xs">
                {r.server}: {toolLabel(r.tool)}
              </span>
              <span className="shrink-0 rounded-full border border-status-failed/30 px-2 py-px text-3xs text-status-failed">
                {kindName(r.kind)}
              </span>
              <Button
                size="sm"
                variant="ghost"
                className="h-6 px-1.5"
                aria-label={`Remove ${r.server}: ${toolLabel(r.tool)}`}
                disabled={busy}
                onClick={() => saving.mutate({ remove: { server: r.server, tool: r.tool } })}
              >
                <X />
              </Button>
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <Input
              aria-label="MCP server"
              aria-describedby="tool-kind-problem"
              placeholder="MCP server"
              list="tool-kind-servers"
              className="h-7 w-36 text-xs"
              value={server}
              onChange={(e) => setServer(e.target.value)}
            />
            <datalist id="tool-kind-servers">
              {names.map((n: string) => (
                <option key={n} value={n} />
              ))}
            </datalist>
            <Input
              aria-label="Tool"
              aria-describedby="tool-kind-problem"
              placeholder="tool, or * for every tool"
              className="h-7 w-44 text-xs"
              value={tool}
              onChange={(e) => setTool(e.target.value)}
            />
            <select
              aria-label="What it does"
              className="h-7 rounded-md border border-border bg-background px-1.5 text-xs"
              value={kind}
              onChange={(e) => setKind(ActionKind.parse(e.target.value))}
            >
              {ActionKind.options.map((k) => (
                <option key={k} value={k}>
                  {kindName(k)}
                </option>
              ))}
            </select>
            <Button
              size="sm"
              variant="outline"
              className="h-7"
              disabled={busy || !server.trim() || !tool.trim() || problem !== null}
              onClick={add}
            >
              Declare
            </Button>
          </div>
          <div id="tool-kind-problem" role="status" className="text-2xs text-status-waiting">
            {problem}
          </div>
          <div className="text-2xs text-muted-foreground">
            Names as the agent CLI shows them, case included. Agent Rishi's own tools (pull
            requests, issues, comments) need no declaration.
          </div>
        </div>
      </SettingRow>
    </SettingsSection>
  );
}
