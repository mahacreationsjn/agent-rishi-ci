import type { FactoryLoop } from "@agent-rishi/contracts";
import { CI_KICK_NUDGE } from "./ci-kick";
import type { FactoryContext } from "./context";

/** A parked operation still has to belong to the current stage or scout round. */
export function pruneHeldFollowups(ctx: FactoryContext, loop: FactoryLoop): void {
  const { scout, projectId } = loop;
  const round = scout.round;
  const current = new Map<string, Set<string>>();
  const keep = (sessionId: string | null | undefined, ...intents: string[]) => {
    if (!sessionId) return;
    const keys = current.get(sessionId) ?? new Set<string>();
    for (const intent of intents) keys.add(intent);
    current.set(sessionId, keys);
  };
  if (loop.state !== "stopped") {
    for (const item of ctx.store.items(projectId)) {
      const id = item.id;
      if (item.stage === "building") {
        if (
          !item.nudges.builder_investigate &&
          (!item.investigation || item.specApproval?.state === "changes_requested")
        ) {
          keep(item.builderSessionId, `${id}:investigate`);
        }
        if (!item.nudges.builder_no_pr) keep(item.builderSessionId, `${id}:builder-nudge`);
        keep(item.builderSessionId, `${id}:late-review:${item.attempts}`);
      }
      if (item.stage === "verifying") {
        if (item.nudges[CI_KICK_NUDGE]) keep(item.builderSessionId, `${id}:ci`);
        if (item.checks.some((check) => check.state === "fail")) {
          keep(item.builderSessionId, `${id}:fix:${item.attempts + 1}`);
        }
        keep(item.reviewerSessionId, `${id}:rereview`, `${id}:recheck`, `${id}:reviewer-nudge`);
      }
      if (item.stage === "reverted") {
        keep(item.builderSessionId, `${id}:reverted:${item.attempts + 1}`);
      }
      if (item.pr?.state === "open" || item.pr?.state === "draft") {
        keep(item.builderSessionId, `${id}:rebase`);
      }
    }
    if (!loop.drain) {
      if (round) {
        keep(scout.sessionId, `${round.id}:scout-nudge`, `${round.id}:file`);
        for (const area of round.plan?.pending ?? []) {
          const key = `${round.id}:lens:${area}`;
          keep(scout.lensSessions[area], key, `${key}:compact`);
        }
        for (const lens of round.lenses.filter((entry) => !entry.reported)) {
          keep(lens.sessionId, `${round.id}:lens-nudge:${lens.area}`);
        }
      } else {
        const key = `scout-plan:${scout.rounds + 1}`;
        keep(scout.sessionId, key, `${key}:compact`);
      }
    }
  }
  for (const session of ctx.sessions.list(projectId)) {
    const keys = current.get(session.id);
    ctx.sessions.pruneFactoryOutbox(session.id, (intent) => keys?.has(intent) ?? false);
  }
}
