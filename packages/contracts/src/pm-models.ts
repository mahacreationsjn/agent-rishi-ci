import { z } from "zod";
import { Id } from "./common";
import { ConnectionId, ModelToolCheckResult } from "./connections";
import { SessionModelSource } from "./model-profiles";

/**
 * A `(connection or sign-in, model)` candidate evaluated against a project's policy,
 * tool-call checks, runner availability, usage limits, and budgets.
 */
export const PmModelChoice = z.strictObject({
  source: SessionModelSource,
  kind: z.enum(["connection", "sign-in"]),
  provider: z.string().min(1),
  connectionId: ConnectionId.nullable(),
  connectionName: z.string().nullable(),
  model: z.string().nullable(),
  toolCheck: ModelToolCheckResult.nullable(),
  /** True when the active model profile and project execution backend permit this pair. */
  allowedByPolicy: z.boolean(),
  /** True when this pair can start a session right now. */
  available: z.boolean(),
  /** Why this pair is disallowed or unavailable, or null when ready. */
  reason: z.string().nullable(),
  /** True when this pair is listed in `settings.routing.agent`. */
  inRouting: z.boolean(),
  /** True when this provider is the project's configured default provider. */
  isProjectDefault: z.boolean(),
});
export type PmModelChoice = z.infer<typeof PmModelChoice>;

/** Response for `list_model_choices` / `GET /api/projects/:id/model-choices`. */
export const PmModelChoicesResponse = z.strictObject({
  projectId: Id,
  choices: z.array(PmModelChoice),
});
export type PmModelChoicesResponse = z.infer<typeof PmModelChoicesResponse>;
