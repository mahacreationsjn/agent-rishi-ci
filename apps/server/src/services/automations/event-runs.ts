import type { Automation, Project, RawEventEnvelope } from "@agent-rishi/contracts";
import { errorMessage } from "../errors";
import { isUnattendedIssue } from "../github/issues";
import {
  factoryOwnsIntake,
  startedByAutomation,
  type TriggerEvent,
  triggerEvents,
  triggerMatches,
} from "./event-triggers";
import type { AutomationExecutor, FireRequest } from "./executor";
import type { TriageService } from "./triage";

export interface EventRunsDeps {
  automations: () => Automation[];
  projects: () => Project[];
  session: Parameters<typeof triggerEvents>[1];
  /** On, not paused, and firing on its own in that project. */
  fires: (automation: Automation, project: Project) => boolean;
  request: (automation: Automation, project: Project, event: TriggerEvent) => FireRequest;
  fire: (request: FireRequest) => Promise<unknown>;
  executor: Pick<AutomationExecutor, "newRun" | "recordSkipped">;
  triage: Pick<TriageService, "mayStartWork">;
  log?: (message: string) => void;
}

/** Fires event-triggered automations for the events that match them (§10). */
export class EventRuns {
  constructor(private readonly deps: EventRunsDeps) {}

  dispatch(events: RawEventEnvelope[]): void {
    const { session } = this.deps;
    const triggers = triggerEvents(events, session);
    if (triggers.length === 0) return;
    const all = this.deps.automations().filter((a) => a.trigger.type === "event");
    // Several of one occurrence (its new comments) are one run at most.
    for (const [, group] of Map.groupBy(triggers, (t) => t.occurrenceSeq)) {
      const project = this.deps.projects().find((p) => p.id === group[0]?.projectId);
      if (!project) continue;
      for (const automation of all) {
        const matching = group.filter(
          (event) =>
            triggerMatches(automation, event) && !startedByAutomation(automation, event, session),
        );
        if (matching.length === 0 || !this.deps.fires(automation, project)) continue;
        void this.fireFor(automation, project, matching).catch((error) =>
          this.deps.log?.(`automations: event run of ${automation.id}: ${errorMessage(error)}`),
        );
      }
    }
  }

  /**
   * Fire for the newest of `events` that may start this. GitHub text is a prompt, and anyone can
   * write it on a public repository: a session starts only on that of someone the project trusts
   * (as for triage). A message to the PM or a triage run may be about anyone's: the PM's own
   * tools check who wrote an issue before work starts on it.
   */
  private async fireFor(
    automation: Automation,
    project: Project,
    events: TriggerEvent[],
  ): Promise<void> {
    const { executor, fire } = this.deps;
    const request = (event: TriggerEvent) => ({
      ...this.deps.request(automation, project, event),
      occurrence: `event:${event.occurrenceSeq}`,
      issue: event.issue,
    });
    const newest = events.at(-1);
    if (!newest) return;
    if (factoryOwnsIntake(automation, newest.event, project)) {
      executor.recordSkipped(executor.newRun(request(newest)), "factory_intake");
      return;
    }
    if (automation.action.type !== "start_session") {
      await fire(request(newest));
      return;
    }
    for (const event of events.toReversed()) {
      if (!(await this.mayStart(project, event))) continue;
      await fire(request(event));
      return;
    }
    executor.recordSkipped(executor.newRun(request(newest)), "untrusted_author");
  }

  private async mayStart(project: Project, { outside, author, issue }: TriggerEvent) {
    if (!outside) return true;
    if (!outside.comment && isUnattendedIssue(issue?.body)) return false;
    return this.deps.triage.mayStartWork(project, author, outside);
  }
}
