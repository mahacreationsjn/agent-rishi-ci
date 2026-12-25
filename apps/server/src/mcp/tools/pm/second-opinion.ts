import { CheckRounds, ProviderId, ReasoningEffort, type Session } from "@agent-rishi/contracts";
import { z } from "zod";
import type { AppServices } from "../../../services/container";
import { reportToOf } from "../../../services/orchestration/passed-on";
import type { StartedFrom } from "../../../services/sessions/origin";
import { autoOrder } from "../../../services/sessions/provider-order";
import { defineTool, ToolError } from "../../define";
import { agentSessionOf, projectFor } from "../shared/helpers";
import { assertProviderLoaded, describeProviderParam } from "../shared/provider-choices";
import { assertMayStartOnIssues, assertTrustedIssues } from "./issue-trust";

/** Start options of "keep going until checks pass" (§9), as `start_session` takes them. */
export const ChecksOptions = {
  untilChecksPass: z
    .boolean()
    .optional()
    .describe(
      "Keep going until the project's own checks pass: they run after each turn and failures go back to the agent. Ignored in a project without checks.",
    ),
  checkRounds: CheckRounds.optional().describe("At most this many rounds of it (default 3)."),
};

const FOCUS_MAX = 4_000;

/** The PM session that asks, as the starter of the session it gets. */
function startedByPm(services: AppServices, sessionId: string | null): StartedFrom {
  return {
    startedBy: {
      kind: "pm",
      id: sessionId ?? undefined,
      reportTo: reportToOf(services, sessionId),
    },
    parentSessionId: sessionId,
  };
}

/** The session named, once the PM may start work on its issue in this turn (`issue-trust.ts`). */
async function sourceFor(
  services: AppServices,
  id: string,
  caller: { projectId: string; sessionId: string | null; caller: "mcp" | "ui" },
  check = assertTrustedIssues,
): Promise<Session> {
  const source = agentSessionOf(services, id, caller.projectId);
  const project = projectFor(services, caller.projectId);
  await check(services, caller, project, source.issue ? [source.issue.number] : []);
  return source;
}

/**
 * Who reviews when the PM names no provider: the first ready one other than the author's that can
 * be kept read-only, else the author's own in a fresh conversation, as the UI picks (§9).
 */
async function reviewerFor(services: AppServices, source: Session): Promise<string> {
  const ready = (await services.factory.providerChoices())
    .filter((c) => c.runnable && c.id !== source.provider)
    .map((c) => c.id);
  const readOnly = new Set(
    services.runners
      .forSession(source.id)
      .providers()
      .filter((p) => p.capabilities.readOnly)
      .map((p) => p.id),
  );
  return autoOrder(ready).find((id) => readOnly.has(id)) ?? source.provider;
}

/** `request_review` (§9 Reviewing a session): an independent read-only review of a session's work. */
export const requestReview = defineTool({
  name: "request_review",
  description:
    "Get an independent, read-only review of one of this project's agent sessions, once its turn has ended: a new session on another provider reads the whole change and records a verdict with findings. You hear when it finishes; get_session on it shows the verdict and findings under `review`, and message_session passes the right ones on to the author. Use it before work you are unsure of is merged. The factory reviews its own work: don't use it there.",
  roles: ["pm"],
  scope: "project",
  describeInput: describeProviderParam(
    "provider",
    "Leave it out for the first ready provider other than the author's that can be kept read-only, else the author's own.",
    "One that can't be kept read-only is refused.",
  ),
  input: z.object({
    sessionId: z.string().min(1),
    provider: ProviderId.optional(),
    model: z.string().min(1).optional(),
    effort: ReasoningEffort.optional(),
    focus: z.string().trim().min(1).max(FOCUS_MAX).optional(),
  }),
  handler: async (
    { sessionId: id, provider, ...rest },
    { services, projectId, sessionId, caller },
  ) => {
    const source = await sourceFor(services, id, { projectId, sessionId, caller });
    const named = provider === "auto" ? undefined : provider;
    await assertProviderLoaded(services, named);
    const target = named ?? (await reviewerFor(services, source));
    const started = await services.sessions.review(
      source.id,
      { ...rest, provider: target },
      startedByPm(services, sessionId),
    );
    return {
      reviews: source.id,
      provider: target,
      ...started,
      status: started.status ?? "started",
    };
  },
});

/** `hand_off_session` (§9 Handing a session off): the same work, continued on another provider. */
export const handOffSession = defineTool({
  name: "hand_off_session",
  description:
    "Continue one of this project's agent sessions in a new session on another provider (or model), with its code as it is now and a brief of its work instead of its conversation. Use it when the session's provider is at its limit, failing or stuck. The old session stays as it is and must have no turn running; don't send it more work afterwards. For a fresh piece of work use start_session.",
  roles: ["pm"],
  scope: "project",
  describeInput: describeProviderParam(
    "provider",
    "Required.",
    "Pick one that is ready: on one that isn't, the new session fails to start.",
  ),
  input: z.object({
    sessionId: z.string().min(1),
    provider: ProviderId,
    model: z.string().min(1).optional(),
    effort: ReasoningEffort.optional(),
    note: z
      .string()
      .trim()
      .min(1)
      .max(FOCUS_MAX)
      .optional()
      .describe("What to do next; left out, it continues where the old session left off."),
  }),
  handler: async ({ sessionId: id, ...req }, { services, projectId, sessionId, caller }) => {
    // It starts a session that may write, with a brief of the PM's: the rule for start_session.
    const by = { projectId, sessionId, caller };
    const source = await sourceFor(services, id, by, assertMayStartOnIssues);
    if (req.provider === "auto") throw new ToolError("Name the provider that takes over.");
    await assertProviderLoaded(services, req.provider);
    if (services.factory.data.itemForSession(projectId, source.id)) {
      throw new ToolError(
        "The factory is working in this session and moves its work to another provider itself. Use factory_retry_item if it is stuck.",
      );
    }
    const started = await services.sessions.handoff(
      source.id,
      req,
      startedByPm(services, sessionId),
    );
    return { continues: source.id, ...started, status: started.status ?? "started" };
  },
});
