import {
  BudgetStopAnswer,
  DismissInboxRequest,
  ListInboxQuery,
  NewestModelActionRequest,
  ResolveInboxRequest,
  RestoreInboxRequest,
} from "@agent-rishi/contracts";
import { Hono } from "hono";
import type { AppServices } from "../services/container";
import { badRequest } from "../services/errors";
import { retryRunFailed } from "../services/inbox-retry";
import { decideGithubComment } from "../services/integrations/github-comment";
import { jsonBody, queryOf } from "./validate";

/**
 * `/api/inbox`: list, counts, resolve in place, retry a failed run, bulk dismiss and its undo
 * (§11.1).
 */
export function inboxRoutes(s: AppServices) {
  return (
    new Hono()
      .get("/", queryOf(ListInboxQuery), (c) => c.json(s.inbox.list(c.req.valid("query"))))
      .get("/counts", (c) => c.json(s.inbox.counts()))
      .post("/dismiss", jsonBody(DismissInboxRequest), (c) => {
        const { ids, filter, note } = c.req.valid("json");
        const scope = ids ? { ids } : { filter: filter ?? {} };
        return c.json(s.inbox.dismissMany(scope, note));
      })
      .post("/restore", jsonBody(RestoreInboxRequest), (c) =>
        c.json(s.inbox.restoreMany(c.req.valid("json").ids)),
      )
      .get("/:id", (c) => c.json(s.inbox.get(c.req.param("id"))))
      .post("/:id/resolve", jsonBody(ResolveInboxRequest), async (c) => {
        const id = c.req.param("id");
        const request = c.req.valid("json");
        if (request.integrationApproval) {
          if (request.status !== "resolved" || request.response || request.note !== undefined) {
            throw badRequest("Send only the integration decision", "invalid_integration_decision");
          }
          return c.json(await decideGithubComment(s, id, request.integrationApproval));
        }
        return c.json(await s.inbox.resolve(id, request));
      })
      // A budget that stopped work: raise its limit, allow the rest of the period, or keep it (§8).
      .post("/:id/budget", jsonBody(BudgetStopAnswer), (c) =>
        c.json(s.usage.answerBudgetStop(s.inbox.get(c.req.param("id")), c.req.valid("json"))),
      )
      // Stay on the earlier model or accept an offered newest-model switch (#156).
      .post("/:id/newest-model", jsonBody(NewestModelActionRequest), (c) =>
        c.json(s.newestModel.respond(c.req.param("id"), c.req.valid("json"))),
      )
      .post("/:id/retry", async (c) => {
        const item = await retryRunFailed(
          {
            inbox: s.inbox,
            repo: s.sessionRepo,
            sessions: s.sessions,
            sender: (session) => s.orchestration.loops.retrySender(session),
            runnable: (provider) => s.factory.providerRunnableNow(provider),
          },
          c.req.param("id"),
        );
        return c.json({ item });
      })
  );
}
