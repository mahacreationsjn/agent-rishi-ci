import { z } from "zod";
import { Id, Role } from "./common";
import { ApiProvider } from "./connections";
import { WebEvidence } from "./evidence";
import { Capability } from "./model-profiles";
import { ExactModel } from "./model-proof";
import { Ownership } from "./ownership";
import { VaultItemId, VaultRole } from "./vault";

/** Stable name used by team steps and Vault role grants (§9.1). */
export const RoleTemplateId = VaultRole;
export type RoleTemplateId = z.infer<typeof RoleTemplateId>;

/** A model capability and an optional preference among the models the profile allows. */
export const RoleTemplateModel = z
  .strictObject({
    capability: Capability,
    preference: z
      .discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("cheaper") }),
        z.strictObject({ kind: z.literal("stronger") }),
        z.strictObject({ kind: z.literal("different-provider"), from: RoleTemplateId }),
        z.strictObject({ kind: z.literal("connection"), provider: ApiProvider }),
      ])
      .optional(),
    exact: ExactModel.optional(),
  })
  .refine(
    ({ exact, preference }) => !exact || !preference || preference.kind === "different-provider",
    { path: ["preference"], message: "One exact model leaves nothing to prefer" },
  );
export type RoleTemplateModel = z.infer<typeof RoleTemplateModel>;

/** Requested role rights. Policy decisions and Vault values stay outside the template. */
export const RoleTemplateRight = z.enum([
  "read-repository",
  "write-code",
  "use-web",
  "use-browser",
  "create-github-issues",
]);
export type RoleTemplateRight = z.infer<typeof RoleTemplateRight>;

export const ROLE_FIELDS = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);

/** The longest text a report field holds. */
export const MAX_REPORT_TEXT = 64_000;

const ReportField = z
  .strictObject({
    name: ROLE_FIELDS,
    /** `evidence`: a list of citations, each checked against what the role's session opened. */
    type: z.enum(["string", "number", "boolean", "evidence"]),
    required: z.boolean().default(true),
    /** The longest text that will do; a longer answer is asked again. */
    maxChars: z.int().min(1).max(MAX_REPORT_TEXT).optional(),
    /** How many of the places it cites the role must have opened. */
    minOpened: z.int().min(1).max(100).optional(),
    web: WebEvidence.optional(),
  })
  .refine(({ type, minOpened, web }) => type === "evidence" || (!minOpened && !web), {
    path: ["type"],
    message: "Only evidence has something to open",
  })
  .refine(({ type, maxChars }) => type === "string" || maxChars === undefined, {
    path: ["maxChars"],
    message: "Only text has a longest length",
  });

/** A role declaration in a home or repository teams folder. Grants refer to item IDs. */
export const RoleTemplateFile = z
  .strictObject({
    kind: z.literal("role_template"),
    version: z.literal(1),
    id: RoleTemplateId,
    name: z.string().trim().min(1).max(100),
    instructions: z.string().trim().min(1).max(32_000),
    model: RoleTemplateModel,
    rights: z
      .array(RoleTemplateRight)
      .max(RoleTemplateRight.options.length)
      .refine((rights) => new Set(rights).size === rights.length, "Each right may be listed once")
      .default([]),
    vaultGrants: z
      .array(VaultItemId)
      .max(50)
      .refine((items) => new Set(items).size === items.length, "Each Vault item may be listed once")
      .default([]),
    budget: z.strictObject({ limitUsd: z.number().positive() }).optional(),
    report: z
      .array(ReportField)
      .max(50)
      .refine(
        (fields) => new Set(fields.map((field) => field.name)).size === fields.length,
        "Each report field needs a unique name",
      )
      .default([]),
  })
  .refine(
    (role) =>
      role.model.preference?.kind !== "different-provider" ||
      role.model.preference.from !== role.id,
    { path: ["model", "preference", "from"], message: "The preference must refer to another role" },
  );
export type RoleTemplateFile = z.infer<typeof RoleTemplateFile>;

/** Factory session work that currently runs under the agent MCP role. */
export const FactoryTemplateRole = z.enum([
  "builder",
  "reviewer",
  "integrator",
  "revert",
  "scout",
  "lens",
]);
export type FactoryTemplateRole = z.infer<typeof FactoryTemplateRole>;

const HomeFileOrigin = z.strictObject({ source: z.literal("home_file"), file: z.string().min(1) });
const ProjectFileOrigin = z.strictObject({
  source: z.literal("project_file"),
  file: z.string().min(1),
  projectId: Id,
});
export const RoleTemplateFileOrigin = z.discriminatedUnion("source", [
  HomeFileOrigin,
  ProjectFileOrigin,
]);
export type RoleTemplateFileOrigin = z.infer<typeof RoleTemplateFileOrigin>;

export const RoleTemplateEntry = z.discriminatedUnion("source", [
  z.strictObject({
    ...Ownership.shape,
    source: z.literal("builtin"),
    id: RoleTemplateId,
    name: z.string().min(1),
    runtimeRole: Role,
    factoryRole: FactoryTemplateRole.optional(),
  }),
  z.strictObject({
    ...Ownership.shape,
    ...HomeFileOrigin.shape,
    template: RoleTemplateFile,
  }),
  z.strictObject({
    ...Ownership.shape,
    ...ProjectFileOrigin.shape,
    template: RoleTemplateFile,
  }),
]);
export type RoleTemplateEntry = z.infer<typeof RoleTemplateEntry>;

export const RoleTemplateCatalogQuery = z.strictObject({ projectId: Id.optional() });

/** GET /api/role-templates. File errors are scoped to the source that had them. */
export const RoleTemplateCatalogResponse = z.strictObject({
  templates: z.array(RoleTemplateEntry),
  errors: z.array(z.strictObject({ origin: RoleTemplateFileOrigin, message: z.string().min(1) })),
});
export type RoleTemplateCatalogResponse = z.infer<typeof RoleTemplateCatalogResponse>;
