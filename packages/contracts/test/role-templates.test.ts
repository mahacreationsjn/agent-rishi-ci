import { describe, expect, it } from "vitest";
import { RoleTemplateCatalogResponse, RoleTemplateFile } from "../src";

const editor = {
  kind: "role_template",
  version: 1,
  id: "editor",
  name: "Editor",
  instructions: "Verify the plan and report issues.",
  model: { capability: "reasoning", preference: { kind: "different-provider", from: "planner" } },
  rights: ["read-repository"],
  vaultGrants: ["vlt_0123456789abcdef0123456789abcdef"],
  budget: { limitUsd: 5 },
  report: [{ name: "approved", type: "boolean" }],
};

describe("role templates (§9.1)", () => {
  it("round-trips the role declaration and its catalog ownership", () => {
    const role = RoleTemplateFile.parse(editor);
    expect(role.report).toEqual([{ name: "approved", type: "boolean", required: true }]);
    const catalog = {
      templates: [
        {
          owner: "own_0123456789abcdef0123456789abcdef",
          scope: "personal",
          source: "project_file",
          projectId: "p1",
          file: "editor.yaml",
          template: role,
        },
      ],
      errors: [],
    };
    expect(RoleTemplateCatalogResponse.parse(JSON.parse(JSON.stringify(catalog)))).toEqual(catalog);
  });

  it("rejects secret values, unknown rights, duplicate report fields and self references", () => {
    expect(RoleTemplateFile.safeParse({ ...editor, vaultGrants: ["literal-secret"] }).success).toBe(
      false,
    );
    expect(RoleTemplateFile.safeParse({ ...editor, rights: ["publish"] }).success).toBe(false);
    expect(
      RoleTemplateFile.safeParse({ ...editor, report: [...editor.report, ...editor.report] })
        .success,
    ).toBe(false);
    expect(
      RoleTemplateFile.safeParse({
        ...editor,
        model: { ...editor.model, preference: { kind: "different-provider", from: editor.id } },
      }).success,
    ).toBe(false);
    expect(RoleTemplateFile.safeParse({ ...editor, owner: "local" }).success).toBe(false);
  });
});
