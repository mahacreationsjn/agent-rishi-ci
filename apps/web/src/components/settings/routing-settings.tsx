import {
  type RouteChoice,
  type RoutedRole,
  routeList,
  type Snapshot,
} from "@agent-rishi/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, X } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useClient } from "@/lib/api";
import { AGENT_USE, signInAllowed, UTILITY_USE, useModelPolicy } from "@/lib/model-policy";
import { snapshotKey, useSnapshot, useSnapshotData } from "@/lib/queries";
import { choiceKey, describeChoice, moved, routeOptions } from "@/lib/routing";
import { SettingRow, SettingsSection, useSettings } from "./settings-ui";

const ROLES: Array<{ role: RoutedRole; label: string; help: string }> = [
  { role: "orchestrator", label: "Orchestrator", help: "Its new conversations." },
  { role: "pm", label: "Project managers", help: "Each project's PM, when one starts." },
  {
    role: "agent",
    label: "Agent sessions",
    help: "A new session with no provider or model picked, and no project default.",
  },
  {
    role: "utility",
    label: "Utility model",
    help: "Side jobs: titles, follow-ups, summaries. A CLI's own sign-in only.",
  },
];

/**
 * Settings › Providers › Routing (`docs/foundation.md` §6): each role's ordered choices. A new
 * session left to settings takes the first that can be used now, and says which it passed over
 * and why. An empty list: the role's provider setting, then Auto, as before.
 */
export function RoutingSettings() {
  return (
    <SettingsSection
      title="Routing"
      description="An ordered list of models per role. A new session takes the first one that can be used now (ready, not at a usage limit, verified, allowed by the model profile), and says which it passed over and why. Empty: the default above, then Auto. Agent sessions already running wait for a usage limit to reset, as before."
    >
      {ROLES.map((r) => (
        <RouteListRow key={r.role} {...r} />
      ))}
    </SettingsSection>
  );
}

function RouteListRow({ role, label, help }: { role: RoutedRole; label: string; help: string }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const { settings } = useSettings();
  const catalog = useQuery({
    queryKey: ["models", "catalog"],
    queryFn: () => client.models.catalog(),
  });
  // A CLI's own default is judged by the profile as the server judges it (the model it names).
  const policy = useModelPolicy();
  const providers = useSnapshotData((s) => s.runner.providers, []);
  const use = role === "utility" ? UTILITY_USE : AGENT_USE;
  const defaultAllowed = (source: string) => {
    const p = providers.find((x) => `sign-in:${x.id}` === source);
    return !p || signInAllowed(policy, p, null, use);
  };
  const list = routeList(settings.routing[role]);
  const options = routeOptions(catalog.data, role, defaultAllowed).filter(
    (o) => !list.some((c) => choiceKey(c) === choiceKey(o.choice)),
  );
  const [adding, setAdding] = useState("");
  const setList = (next: unknown[]) =>
    queryClient.setQueryData<Snapshot>(snapshotKey, (s) =>
      s
        ? { ...s, settings: { ...s.settings, routing: { ...s.settings.routing, [role]: next } } }
        : s,
    );
  // One save at a time per list (its buttons wait), shown at once; a refused one is undone.
  const saving = useMutation({
    mutationFn: (next: RouteChoice[]) => client.updateSettings({ routing: { [role]: next } }),
    onMutate: (next) => {
      const before = settings.routing[role];
      setList(next);
      return { before };
    },
    onError: (e, _next, ctx) => {
      if (ctx) setList(ctx.before);
      toast.error("Routing not saved", { description: e.message });
    },
    onSuccess: (saved) => setList(saved.routing[role]),
  });
  const save = (next: RouteChoice[]) => saving.mutate(next);
  // Nothing is edited before the saved lists have loaded: an edit made on the empty defaults
  // shown meanwhile would save over the real list.
  const loaded = useSnapshot().isSuccess;
  const busy = saving.isPending || !loaded;
  return (
    <SettingRow label={label} help={help} stacked>
      <div className="w-full space-y-1" data-testid={`route-list-${role}`}>
        {list.length === 0 && (
          <div className="text-2xs text-muted-foreground">
            No list: the default above, then Auto.
          </div>
        )}
        {list.map((c, i) => {
          const { label: text, note } = describeChoice(c, catalog.data, role, defaultAllowed);
          return (
            <div
              key={choiceKey(c)}
              className="flex items-center gap-1.5"
              data-testid="route-choice"
            >
              <span className="w-5 text-right text-2xs text-muted-foreground">{i + 1}.</span>
              <span className="min-w-0 flex-1 truncate font-mono text-xs">{text}</span>
              {note && <span className="shrink-0 text-2xs text-status-waiting">{note}</span>}
              <Button
                size="sm"
                variant="ghost"
                className="h-6 px-1.5"
                aria-label={`Move ${text} up`}
                disabled={busy || i === 0}
                onClick={() => save(moved(list, i, -1))}
              >
                <ArrowUp />
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="h-6 px-1.5"
                aria-label={`Move ${text} down`}
                disabled={busy || i === list.length - 1}
                onClick={() => save(moved(list, i, 1))}
              >
                <ArrowDown />
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="h-6 px-1.5"
                aria-label={`Remove ${text}`}
                disabled={busy}
                onClick={() => save(list.filter((_, j) => j !== i))}
              >
                <X />
              </Button>
            </div>
          );
        })}
        <div className="flex items-center gap-1.5 pt-1">
          <select
            aria-label={`Add to the ${label} routing`}
            className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-1.5 text-xs"
            value={adding}
            onChange={(e) => setAdding(e.target.value)}
          >
            <option value="">Add a model…</option>
            {options.map((o) => (
              <option key={choiceKey(o.choice)} value={choiceKey(o.choice)} disabled={!o.allowed}>
                {o.label}
                {o.allowed ? "" : " (not allowed by the profile)"}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            variant="outline"
            className="h-7"
            disabled={busy || !adding || list.length >= 20}
            onClick={() => {
              const picked = options.find((o) => choiceKey(o.choice) === adding);
              if (picked?.allowed) save([...list, picked.choice]);
              setAdding("");
            }}
          >
            Add
          </Button>
        </div>
      </div>
    </SettingRow>
  );
}
