import type { ModelInfo, Session, Settings, UpdateSessionRequest } from "@agent-rishi/contracts";
import { modelMatches } from "../factory/agent-choice";

type RoleSettings = Settings["providers"];

/** Whether a role's session runs on the model its setting names on `session.provider`. */
export function onConfiguredModel(
  session: Session,
  setting: RoleSettings["pm"],
  models: readonly ModelInfo[],
): boolean {
  const wanted = setting.model ?? models.find((m) => m.isDefault)?.id;
  if (!wanted || !session.model) return !setting.model;
  return modelMatches(models, wanted, session.model);
}

/**
 * The orchestrator's and PMs' conversations that take a changed model or effort of their role's
 * setting: those on the provider it names that ran as the setting said before. Without this a
 * project manager stuck on a model its provider refuses kept failing after the user had chosen
 * another one. A conversation given a model of its own in its chat keeps it.
 */
export function modelChanges(
  sessions: readonly Session[],
  before: RoleSettings,
  now: RoleSettings,
  modelsOf: (provider: string) => readonly ModelInfo[],
): { id: string; change: UpdateSessionRequest }[] {
  return sessions.flatMap((s) => {
    if (s.role === "agent") return [];
    const [was, next] = [before[s.role], now[s.role]];
    if (was.provider !== s.provider || next.provider !== s.provider) return [];
    if (was.model === next.model && was.effort === next.effort) return [];
    if (!onConfiguredModel(s, was, modelsOf(s.provider))) return [];
    return [{ id: s.id, change: { model: next.model, effort: next.effort } }];
  });
}
