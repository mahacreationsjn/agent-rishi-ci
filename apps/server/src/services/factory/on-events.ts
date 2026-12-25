import type { RawEventEnvelope, Session } from "@agent-rishi/contracts";
import { errorMessage } from "../errors";
import type { SessionService } from "../sessions/session-service";
import { flagAllowList, isAllowListNotice } from "./allow-lists";
import type { FactoryContext } from "./context";
import { isFactorySession } from "./starter";
import { answerProviderQuestion } from "./unattended";

/** What the event store appended: unattended questions are answered, and changes wake the loop. */
export function onFactoryEvents(
  ctx: FactoryContext,
  events: RawEventEnvelope[],
  hooks: {
    respond: SessionService["respond"];
    soon: (projectId: string) => void;
    inFactoryMode: (projectId: string) => boolean;
  },
): void {
  for (const e of events) {
    if (e.type === "agent.item.started") {
      if ((e.payload as { item?: { kind?: string } }).item?.kind !== "user_question") continue;
      // After the current append: answering appends events of its own.
      setImmediate(() => void answerProviderQuestion(ctx, hooks.respond, e));
    } else if (isAllowListNotice(e)) {
      // After the current append: it appends the item's change and an inbox item.
      setImmediate(() => {
        try {
          flagAllowList(ctx, e);
        } catch (error) {
          ctx.log?.(`factory: allow-list warning: ${errorMessage(error)}`);
        }
      });
    } else if (e.type === "session.updated") {
      const { session } = e.payload as { session: Session };
      if (session.projectId && isFactorySession(session)) hooks.soon(session.projectId);
    } else if (e.type.startsWith("pr.")) {
      const { pr } = e.payload as { pr: { projectId: string } };
      if (hooks.inFactoryMode(pr.projectId)) hooks.soon(pr.projectId);
    }
  }
}
