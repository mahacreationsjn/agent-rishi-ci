import type { VaultGrant } from "@agent-rishi/contracts";
import type { vaultGrants } from "../../db/schema";
import type { VaultUse } from "./vault-service";

type GrantRow = typeof vaultGrants.$inferSelect;
type Bounds = Pick<GrantRow, "role" | "projectId" | "destination" | "expiresAt">;

export function toGrant(row: GrantRow): VaultGrant {
  return { ...row, scope: row.scope as VaultGrant["scope"] };
}

/** Whether a grant covers this use: every bound it sets matches, and it hasn't ended. */
export function allows(grant: Bounds, use: VaultUse, at: string): boolean {
  if (grant.expiresAt !== null && grant.expiresAt <= at) return false;
  if (grant.role !== null && grant.role !== use.role) return false;
  if (grant.projectId !== null && grant.projectId !== use.projectId) return false;
  return grant.destination === null || grant.destination === use.destination;
}

export function describeBounds(g: Bounds): string {
  const parts = [
    `role ${g.role ?? "any"}`,
    `project ${g.projectId ?? "any"}`,
    `destination ${g.destination ?? "any"}`,
  ];
  if (g.expiresAt) parts.push(`until ${g.expiresAt}`);
  return parts.join(", ");
}

export function describeUse(use: VaultUse): string {
  return [
    `role ${use.role ?? "none"}`,
    `project ${use.projectId ?? "none"}`,
    `destination ${use.destination ?? "none"}`,
  ].join(", ");
}
