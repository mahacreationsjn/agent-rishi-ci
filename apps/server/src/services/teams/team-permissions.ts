import type { RoleTemplateFile, TeamRun, TeamSession } from "@agent-rishi/contracts";

export function needsTeamPermissions(roles: RoleTemplateFile[]): boolean {
  return roles.some(
    (role) => role.rights.some((right) => right !== "read-repository") || role.vaultGrants.length,
  );
}

/**
 * Whether a role's work can be done over with nothing done twice: one that only reads. A role that
 * writes code or clicks in a browser may have changed something before its answer went wrong.
 */
export function onlyReads(role: RoleTemplateFile): boolean {
  return role.rights.every((right) => right === "read-repository" || right === "use-web");
}

export function permissionGate(run: TeamRun): boolean {
  const asks = needsTeamPermissions(run.roles) || run.unlistedModels?.length;
  return Boolean(asks) && !run.permissionApproval;
}

export function roleSession(run: TeamRun, role: RoleTemplateFile): TeamSession {
  return {
    teamId: run.definition.id,
    runId: run.id,
    roleId: role.id,
    capability: role.model.capability,
    permissions: {
      rights: run.permissionApproval
        ? role.rights
        : role.rights.filter((right) => right === "read-repository"),
      vaultItemIds: run.permissionApproval ? role.vaultGrants : [],
    },
  };
}

/** Most of a role's instructions the approval quotes; the file has the rest. */
const QUOTED = 2_000;
const shortened = (text: string) =>
  text.length > QUOTED
    ? `${text.slice(0, QUOTED)}… (${text.length - QUOTED} more characters in the role's file)`
    : text;

/** What the approval covers: each role's rights and keys, and what it is told to do with them. */
export function permissionDetails(run: TeamRun): string {
  const roles = run.roles.filter((role) => needsTeamPermissions([role]));
  const hasCodingRole = roles.some((role) => role.rights.includes("write-code"));
  const body = roles
    .map((role) =>
      [
        `${role.name} (${role.id})`,
        ...role.rights.filter((right) => right !== "read-repository").map((right) => `  ${right}`),
        ...role.vaultGrants.map((item) => `  Vault item ${item}`),
        `  Told: ${shortened(role.instructions)}`,
      ].join("\n"),
    )
    .join("\n\n");
  const rights = hasCodingRole
    ? `Coding task team execution requires Technical Scope & Write Approval:\n\n${body}`
    : body;
  return [...(run.unlistedModels ?? []), rights].filter(Boolean).join("\n\n");
}
