import { type RoleTemplateFile, TeamDefinitionFile, type TeamRun } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import {
  needsTeamPermissions,
  onlyReads,
  permissionGate,
  roleSession,
} from "../src/services/teams/team-permissions";

const VAULT_A = `vlt_${"a".repeat(32)}`;
const VAULT_B = `vlt_${"b".repeat(32)}`;
const NOW = "2026-11-10T10:00:00.000Z";

function role(
  id: string,
  overrides: Partial<Pick<RoleTemplateFile, "rights" | "vaultGrants" | "model">> = {},
): RoleTemplateFile {
  return {
    kind: "role_template",
    version: 1,
    id,
    name: id,
    instructions: `Do ${id} work.`,
    model: { capability: "reasoning" },
    rights: [],
    vaultGrants: [],
    report: [],
    ...overrides,
  };
}

function run(overrides: Partial<TeamRun> = {}): TeamRun {
  const roles = overrides.roles ?? [role("reader", { rights: ["read-repository"] })];
  return {
    id: "run-1",
    projectId: "p1",
    definition: TeamDefinitionFile.parse({
      kind: "team",
      version: 1,
      id: "team-1",
      name: "Test Team",
      steps: [{ kind: "role", id: "work", role: "reader", inputs: [] }],
    }),
    roles,
    goal: "Test permissions",
    context: [],
    step: 0,
    status: "ready",
    reason: null,
    reports: [],
    loop: { phase: "plan", reviews: 0 },
    active: null,
    gateId: null,
    approvals: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe("team permissions", () => {
  it("treats empty, repository-read, and web-read roles as read-only", () => {
    expect(onlyReads(role("empty"))).toBe(true);
    expect(onlyReads(role("reader", { rights: ["read-repository"] }))).toBe(true);
    expect(onlyReads(role("web-reader", { rights: ["read-repository", "use-web"] }))).toBe(true);
    expect(onlyReads(role("browser", { rights: ["use-web"] }))).toBe(true);
  });

  it("does not treat roles that can write, post, or drive a browser as read-only", () => {
    for (const right of ["write-code", "use-browser", "create-github-issues"] as const) {
      expect(onlyReads(role("acting", { rights: ["read-repository", right] }))).toBe(false);
    }
  });

  it("asks for approval for anything beyond repository reads or for Vault grants", () => {
    expect(needsTeamPermissions([role("reader", { rights: ["read-repository"] })])).toBe(false);
    expect(needsTeamPermissions([role("reader", { rights: ["read-repository", "use-web"] })])).toBe(
      true,
    );
    expect(needsTeamPermissions([role("writer", { rights: ["write-code"] })])).toBe(true);
    expect(needsTeamPermissions([role("keyed", { vaultGrants: [VAULT_A] })])).toBe(true);
  });

  it("gates runs that ask for permissions or unlisted models until approved", () => {
    const reader = role("reader", { rights: ["read-repository"] });
    const webReader = role("web-reader", { rights: ["read-repository", "use-web"] });
    const writer = role("writer", { rights: ["read-repository", "write-code"] });
    const keyed = role("keyed", { vaultGrants: [VAULT_A] });
    const approval = { gateId: "gate-1", approvedAt: NOW };

    expect(permissionGate(run({ roles: [reader] }))).toBe(false);
    expect(permissionGate(run({ roles: [webReader] }))).toBe(true);
    expect(permissionGate(run({ roles: [writer] }))).toBe(true);
    expect(permissionGate(run({ roles: [keyed] }))).toBe(true);
    expect(permissionGate(run({ roles: [reader], unlistedModels: ["custom-model"] }))).toBe(true);
    expect(permissionGate(run({ roles: [reader], unlistedModels: [] }))).toBe(false);

    expect(permissionGate(run({ roles: [writer], permissionApproval: approval }))).toBe(false);
    expect(
      permissionGate(
        run({ roles: [reader], unlistedModels: ["custom-model"], permissionApproval: approval }),
      ),
    ).toBe(false);
  });

  it("filters a role session to repository reads and no Vault grants without approval", () => {
    const worker = role("worker", {
      rights: ["read-repository", "use-web", "write-code"],
      vaultGrants: [VAULT_A, VAULT_B],
      model: { capability: "code-agent" },
    });
    const current = run({ roles: [worker] });
    expect(roleSession(current, worker)).toEqual({
      teamId: "team-1",
      runId: "run-1",
      roleId: "worker",
      capability: "code-agent",
      permissions: { rights: ["read-repository"], vaultItemIds: [] },
    });
  });

  it("preserves every right and Vault grant once the run is approved", () => {
    const worker = role("worker", {
      rights: ["read-repository", "use-web", "write-code"],
      vaultGrants: [VAULT_A, VAULT_B],
      model: { capability: "code-agent" },
    });
    const current = run({
      roles: [worker],
      permissionApproval: { gateId: "gate-1", approvedAt: NOW },
    });
    expect(roleSession(current, worker)).toEqual({
      teamId: "team-1",
      runId: "run-1",
      roleId: "worker",
      capability: "code-agent",
      permissions: {
        rights: ["read-repository", "use-web", "write-code"],
        vaultItemIds: [VAULT_A, VAULT_B],
      },
    });
  });
});
