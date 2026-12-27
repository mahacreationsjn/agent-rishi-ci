/**
 * What the orchestrator and project managers do instead of a call their read-only session refuses.
 * Without it, a model that began the work itself takes the refusal for the end of the request.
 */
export const ROLE_ADVICE =
  "You don't do the work in this session: act through Agent Rishi tools instead (a project manager has an agent do it with `start_session`, the orchestrator passes it to the project manager with `ask_pm`).";
