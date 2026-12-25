import type { AutomationListItem } from "@agent-rishi/contracts";
import { useState } from "react";
import { type AskedAutomation, ConfirmAutomation } from "./confirm-automation";
import { needsLook, useDefaultLevel } from "./level";
import { useAutomationActions } from "./use-automation-actions";

/**
 * `useAutomationActions` for a list, where a row can't show all that its switch says yes to: an
 * automation that needs a look is shown before it is switched on or run. Render `dialog` once.
 */
export function useAutomationListActions(projectId: string) {
  const actions = useAutomationActions(projectId);
  const fallback = useDefaultLevel(projectId);
  const [asked, setAsked] = useState<AskedAutomation | null>(null);
  const start = ({ item, enable }: AskedAutomation) => {
    const { id, name } = item.automation;
    if (enable) actions.toggle.mutate({ item, enabled: true });
    else actions.run.mutate({ id, name, revision: item.revision });
  };
  const ask = (next: AskedAutomation) =>
    needsLook(next.item, fallback) ? setAsked(next) : start(next);
  return {
    ...actions,
    fallback,
    switchTo: (item: AutomationListItem, enabled: boolean) =>
      enabled ? ask({ item, enable: true }) : actions.toggle.mutate({ item, enabled }),
    runNow: (item: AutomationListItem) => ask({ item, enable: false }),
    dialog: (
      <ConfirmAutomation
        item={asked?.item ?? null}
        enable={asked?.enable ?? false}
        fallback={fallback}
        onCancel={() => setAsked(null)}
        onConfirm={() => {
          if (asked) start(asked);
          setAsked(null);
        }}
      />
    ),
  };
}
