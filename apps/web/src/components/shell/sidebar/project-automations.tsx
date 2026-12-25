import { ChevronRight, Workflow } from "lucide-react";
import { useState } from "react";
import { useAutomationListActions } from "@/components/automations/use-list-actions";
import { StatusDot } from "@/components/common/status-dot";
import { Switch } from "@/components/ui/switch";
import { stateIn, switchValue, useAutomations } from "@/lib/automations";
import { cn } from "@/lib/utils";
import { childRow, grandchildGroup, NavRow } from "./nav-row";

/**
 * A project's automations in the sidebar (§13): the Automations page link with how many are
 * on, and expandable rows with their switches.
 */
export function ProjectAutomations({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const { data } = useAutomations(projectId);
  const actions = useAutomationListActions(projectId);
  const items = data?.automations ?? [];
  const on = items.filter((i) => stateIn(i, projectId)?.enabled).length;
  return (
    <>
      {actions.dialog}
      <div className="relative flex items-center">
        <NavRow
          href={`/projects/${projectId}/automations`}
          link={{ to: "/projects/$projectId/automations", params: { projectId } }}
          className={cn(childRow, "h-7 pr-8 text-xs text-muted-foreground")}
          exact={false}
        >
          <Workflow className="size-3.5 shrink-0" />
          <span className="flex-1 truncate">Automations</span>
          <span className="text-3xs tabular-nums" data-testid="sidebar-automations-on">
            {on} on
          </span>
        </NavRow>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="absolute right-1 flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-border hover:text-foreground"
          aria-label={open ? "Hide automations" : "Show automations"}
          aria-expanded={open}
        >
          <ChevronRight className={cn("size-3 transition-transform", open && "rotate-90")} />
        </button>
      </div>
      {open && items.length > 0 && (
        <div className={grandchildGroup}>
          {items.map((item) => {
            const state = stateIn(item, projectId);
            return (
              <div key={item.automation.id} className="flex h-7 items-center gap-1 pr-2">
                <NavRow
                  href={`/projects/${projectId}/automations/${item.automation.id}`}
                  link={{
                    to: "/projects/$projectId/automations/$automationId",
                    params: { projectId, automationId: item.automation.id },
                  }}
                  className="h-6 min-w-0 flex-1 pr-1 pl-2 text-xs before:-left-[6px]"
                >
                  <StatusDot tone={state?.paused ? "waiting" : state?.enabled ? "done" : "idle"} />
                  <span className={cn("truncate", !state?.enabled && "text-subtle-foreground")}>
                    {item.automation.name}
                  </span>
                </NavRow>
                <Switch
                  size="sm"
                  checked={switchValue(item, projectId)}
                  onCheckedChange={(enabled) => actions.switchTo(item, enabled)}
                  aria-label={`Enable ${item.automation.name}`}
                />
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
