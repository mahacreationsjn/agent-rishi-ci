import {
  type AutomationRun,
  type ConflictDecision,
  StartSessionRequest,
} from "@agent-rishi/contracts";
import type { FireRequest } from "./executor";
import type { TriggerKind } from "./guards";
import { OUTSIDE_TEXT_RULE, promptName, quoteOutside, renderTemplate, runHeader } from "./prompt";

const TRIGGER_TEXT: Record<TriggerKind, string> = {
  cron: "scheduled",
  catch_up: "catching up a missed schedule",
  event: "event trigger",
  manual: "run by hand",
};

/** The message a `message_pm` run sends. */
export function pmMessage({ automation, triggeredBy, vars }: FireRequest, message: string): string {
  const head = `Automation "${promptName(automation)}" (${TRIGGER_TEXT[triggeredBy]}):`;
  const text = renderTemplate(message, quoteOutside(vars));
  return [head, text, ...(triggeredBy === "event" ? [OUTSIDE_TEXT_RULE] : [])].join("\n\n");
}

/** The session a `start_session` run asks for. */
export function startRequest(
  req: FireRequest,
  run: AutomationRun,
  decision: ConflictDecision | undefined,
) {
  const { automation, project } = req;
  if (automation.action.type !== "start_session") throw new Error("not a session action");
  const action = automation.action;
  const prompt = renderTemplate(action.prompt, quoteOutside(req.vars));
  return StartSessionRequest.parse({
    projectId: project.id,
    role: "agent",
    provider: action.provider,
    model: action.model,
    effort: action.effort,
    autonomy: req.autonomy,
    purpose: run.purpose,
    workKey: run.workKey,
    startedBy: run.startedBy,
    title: action.title ? renderTemplate(action.title, req.vars) : automation.name,
    issue: req.issue
      ? { number: req.issue.number, url: req.issue.url, title: req.issue.title }
      : undefined,
    input: {
      text: `${runHeader(automation, run.id, TRIGGER_TEXT[req.triggeredBy], project)}\n\n${prompt}`,
      attachments: [],
      from: "automation",
    },
    conflict: decision,
  });
}
