import type { Project, UpdateProjectRequest } from "@agent-rishi/contracts";
import { badRequest } from "../errors";

type DefaultAgent = Pick<Project, "defaultProvider" | "defaultModel" | "defaultEffort">;

/**
 * A project's default provider, model and effort after an update. A model id belongs to its
 * provider, so a new default provider without a model in the same update clears the model and
 * effort; a model or effort without a default provider is refused.
 */
export function defaultAgent(current: DefaultAgent, patch: UpdateProjectRequest): DefaultAgent {
  const provider =
    patch.defaultProvider !== undefined ? patch.defaultProvider : current.defaultProvider;
  const keep = provider === current.defaultProvider;
  const model =
    patch.defaultModel !== undefined ? patch.defaultModel : keep ? current.defaultModel : null;
  const effort =
    patch.defaultEffort !== undefined ? patch.defaultEffort : keep ? current.defaultEffort : null;
  if (provider === null && (model !== null || effort !== null)) {
    throw badRequest(
      "A default model or effort needs a default provider",
      "default_provider_required",
    );
  }
  return { defaultProvider: provider, defaultModel: model, defaultEffort: effort };
}
