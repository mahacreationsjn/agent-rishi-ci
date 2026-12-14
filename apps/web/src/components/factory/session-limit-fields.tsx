import type {
  FactoryLimits,
  FactoryOperationalCaps,
  OperationalCaps,
} from "@agent-rishi/contracts";
import { useId } from "react";
import { Field } from "@/components/automations/form-bits";
import { NumberField } from "@/components/common/number-field";

type Role = keyof FactoryOperationalCaps;

const ROLES: { role: Role; label: string }[] = [
  { role: "builder", label: "Builder" },
  { role: "reviewer", label: "Reviewer" },
];

/**
 * The limits as the form shows them; `scale` turns the shown unit into the saved one. Revise
 * rounds have a setting of their own (Merge checks).
 */
const LIMITS: {
  key: keyof OperationalCaps;
  label: string;
  min: number;
  max: number;
  scale: number;
}[] = [
  { key: "maxTurns", label: "turns", min: 1, max: 500, scale: 1 },
  { key: "maxToolCalls", label: "tool calls", min: 1, max: 2_000, scale: 1 },
  { key: "maxExecutionMs", label: "minutes", min: 1, max: 1_440, scale: 60_000 },
];

/** The caps with one limit set or cleared; undefined when none is left, which is no limit. */
export function setSessionLimit(
  caps: FactoryOperationalCaps | undefined,
  role: Role,
  key: keyof OperationalCaps,
  value: number | null,
): FactoryOperationalCaps | undefined {
  const { [key]: _old, ...rest } = caps?.[role] ?? {};
  const own: OperationalCaps = value === null ? rest : { ...rest, [key]: value };
  const { [role]: _role, ...others } = caps ?? {};
  const next = Object.keys(own).length > 0 ? { ...others, [role]: own } : others;
  return Object.keys(next).length > 0 ? next : undefined;
}

/** Optional limits on how long a builder or reviewer session may work on one item (§10.1). */
export function SessionLimitFields({
  limits,
  onChange,
}: {
  limits: FactoryLimits;
  onChange: (l: FactoryLimits) => void;
}) {
  const id = useId();
  return (
    <div className="space-y-3" data-testid="session-limits">
      <div>
        <p className="text-[13px] font-medium">Session limits per item</p>
        <p className="text-3xs text-muted-foreground">
          Optional. A builder or reviewer that goes over one stops and the item waits for you; a
          retry counts afresh. Empty: no limit.
        </p>
      </div>
      {ROLES.map(({ role, label }) => (
        <div key={role} className="grid gap-3 sm:grid-cols-3">
          {LIMITS.map((limit) => {
            const saved = limits.operationalCaps?.[role]?.[limit.key];
            return (
              <Field
                key={limit.key}
                label={`${label}: ${limit.label}`}
                htmlFor={`${id}-${role}-${limit.key}`}
              >
                <NumberField
                  id={`${id}-${role}-${limit.key}`}
                  optional
                  min={limit.min}
                  max={limit.max}
                  value={saved === undefined ? null : Math.ceil(saved / limit.scale)}
                  placeholder="No limit"
                  onChange={(value) =>
                    onChange({
                      ...limits,
                      operationalCaps: setSessionLimit(
                        limits.operationalCaps,
                        role,
                        limit.key,
                        value === null ? null : value * limit.scale,
                      ),
                    })
                  }
                  className="text-[13px]"
                />
              </Field>
            );
          })}
        </div>
      ))}
    </div>
  );
}
