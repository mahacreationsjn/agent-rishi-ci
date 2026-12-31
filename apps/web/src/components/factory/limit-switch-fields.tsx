import type { FactoryTuning } from "@agent-rishi/contracts";
import { useId } from "react";
import { Field } from "@/components/automations/form-bits";
import { NumberField } from "@/components/common/number-field";
import { SwitchRow } from "./switch-row";

export type LimitSwitchDraft = Pick<
  FactoryTuning,
  "switchProviderOnLimit" | "switchProviderWaitMin"
>;

/**
 * Factory settings under Agents: automatically switch an in-progress builder or reviewer to
 * another eligible provider when it hits a usage limit whose reset is further away than the
 * configured wait time.
 */
export function LimitSwitchFields({
  value,
  onChange,
}: {
  value: LimitSwitchDraft;
  onChange: (next: LimitSwitchDraft) => void;
}) {
  const id = useId();
  return (
    <div className="space-y-3 pt-1" data-testid="limit-switch-fields">
      <SwitchRow
        checked={value.switchProviderOnLimit}
        label="Switch provider at a usage limit"
        help="Moves an in-progress builder or reviewer to another eligible provider (same worktree, branch and pull request; at most twice per item) when the reset is further away than the wait time below. Never picks a token-billed provider where the current one isn't."
        onChange={(switchProviderOnLimit) => onChange({ ...value, switchProviderOnLimit })}
      />
      {value.switchProviderOnLimit && (
        <Field
          label="Wait before switching (minutes)"
          htmlFor={`${id}-wait`}
          hint="A reset nearer than this is waited for instead of switching. Set to 0 to switch immediately."
        >
          <NumberField
            id={`${id}-wait`}
            value={value.switchProviderWaitMin}
            min={0}
            className="h-9 max-w-[140px]"
            onChange={(switchProviderWaitMin) => onChange({ ...value, switchProviderWaitMin })}
          />
        </Field>
      )}
    </div>
  );
}
