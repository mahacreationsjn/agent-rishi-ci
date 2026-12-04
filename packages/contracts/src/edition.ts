import { z } from "zod";
import { AutomationTemplate } from "./automations-api";
import { ProfileName } from "./model-profiles";

/** An administrator-provisioned Linux profile outside the member's data directory. */
export const ManagedModelProfile = z.strictObject({
  directory: z.string().regex(/^\/etc\/[A-Za-z0-9_-]+$/),
  name: ProfileName,
});
export type ManagedModelProfile = z.infer<typeof ManagedModelProfile>;

/**
 * Editions (`docs/foundation.md` §1): Agent Rishi ships as Solo and as Enterprise, built from
 * one repository. Each edition lives in `editions/<id>` and describes itself with an
 * `EditionConfig`; the Foundation (`apps/*`, `packages/*`) never imports an edition.
 */
export const EditionId = z.enum(["solo", "enterprise"]);
export type EditionId = z.infer<typeof EditionId>;

/** An operating system an edition ships installers for (`process.platform` values). */
export const EditionPlatform = z.enum(["win32", "linux", "darwin"]);
export type EditionPlatform = z.infer<typeof EditionPlatform>;

/** An optional automation that an edition offers in the shared template catalog. */
export const EditionAutomationTemplate = AutomationTemplate.omit({ source: true, path: true });
export type EditionAutomationTemplate = z.infer<typeof EditionAutomationTemplate>;

/**
 * What an edition is. Features, default templates and profiles are added here as the
 * Foundation parts they switch are built.
 */
export const EditionConfig = z.strictObject({
  id: EditionId,
  /** Shown to people, e.g. "Agent Rishi Solo". */
  name: z.string().min(1),
  /** One sentence: who it is for. */
  summary: z.string().min(1),
  /** The systems it ships installers for; a release builds only these. */
  platforms: z.array(EditionPlatform).min(1),
  /** Public GitHub repository serving this edition's installers and updater metadata. */
  releaseRepository: z
    .string()
    .regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/)
    .optional(),
  /** Templates users can add explicitly from Automations. */
  automationTemplates: z.array(EditionAutomationTemplate).optional(),
  managedModelProfile: ManagedModelProfile.optional(),
});
export type EditionConfig = z.infer<typeof EditionConfig>;

/** The edition details displayed by the desktop UI. */
export const EditionIdentity = EditionConfig.pick({ id: true, name: true, summary: true });
