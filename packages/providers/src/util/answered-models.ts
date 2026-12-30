import {
  type AgentEvent,
  type AnsweringModels,
  MAX_ANSWERED_MODELS,
  MAX_MODEL_NAME,
} from "@agent-rishi/contracts";

/** Claude Code's name on the messages it writes itself, such as an API error. */
const NO_MODEL = "<synthetic>";

/**
 * The models that answered in a session, by the names that came back. They go out with every
 * usage report, since a turn keeps its latest one.
 */
export class AnsweredModels {
  private readonly names = new Set<string>();
  /** An answer came that names no model, or more names than are kept: nothing is proven. */
  private gap = false;

  constructor(private readonly known: AnsweringModels["known"]) {}

  /** An answer's model; null when the answer names none. */
  note(name: string | null | undefined): void {
    if (name === NO_MODEL) return;
    const kept = name?.trim().slice(0, MAX_MODEL_NAME);
    if (kept && (this.names.has(kept) || this.names.size < MAX_ANSWERED_MODELS)) {
      this.names.add(kept);
    } else this.gap = true;
  }

  /** The event, with the names when it reports usage. */
  stamp(event: AgentEvent): AgentEvent {
    if (event.type !== "usage.updated" || !this.names.size) return event;
    const answered = { models: [...this.names], known: this.gap ? ("asked" as const) : this.known };
    return { ...event, usage: { ...event.usage, answered } };
  }
}
