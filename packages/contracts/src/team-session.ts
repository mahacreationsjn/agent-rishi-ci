import { z } from "zod";
import { Id } from "./common";
import { Capability } from "./model-profiles";
import { RoleTemplateRight } from "./role-templates";
import { VaultItemId, VaultRole } from "./vault";

/** Immutable attribution of a session opened by a team dispatcher. */
export const TeamSession = z.strictObject({
  teamId: VaultRole,
  runId: Id,
  roleId: VaultRole,
  capability: Capability.optional(),
  /** Owner-approved rights copied from the role snapshot for this dispatch. */
  permissions: z
    .strictObject({
      rights: z.array(RoleTemplateRight),
      vaultItemIds: z.array(VaultItemId),
    })
    .optional(),
});
export type TeamSession = z.infer<typeof TeamSession>;

export const teamStepWorkKey = (sessionId: string) => `team-step:${sessionId}`;
export const teamApprovalInboxId = (runId: string) => `team-approval:${runId}`;
