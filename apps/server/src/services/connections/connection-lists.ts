import type { Connection } from "@agent-rishi/contracts";
import { errorMessage } from "../errors";
import type { ConnectionService } from "./connection-service";

const LOOK_MS = 3_600_000;
const MAX_AGE_MS = 24 * 3_600_000;

/**
 * Reads the model list of each verified connection again once a day, which costs no tokens. The
 * list says how much a model takes per request; one kept from before that was read, or before the
 * provider changed it, leaves a session without limits, and the provider refuses its long
 * requests. A list that can't be read now changes nothing: only the owner's own check, and a
 * session that needs the key, say that a connection stopped working.
 */
export class ConnectionLists {
  private timer: NodeJS.Timeout | undefined;
  /** When each connection was last asked, also when that failed. */
  private readonly asked = new Map<string, number>();

  constructor(
    private readonly deps: {
      connections: Pick<ConnectionService, "list" | "check">;
      now?: () => Date;
      log?: (message: string) => void;
    },
  ) {}

  start(): void {
    void this.look();
    this.timer = setInterval(() => void this.look(), LOOK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  async look(): Promise<void> {
    const now = (this.deps.now?.() ?? new Date()).getTime();
    const due = ({ id, level, lastCheck }: Connection) =>
      level === "verified" &&
      now - Math.max(Date.parse(lastCheck?.at ?? "") || 0, this.asked.get(id) ?? 0) >= MAX_AGE_MS;
    for (const { id } of this.deps.connections.list().filter(due)) {
      this.asked.set(id, now);
      await this.deps.connections
        .check(id, true)
        .catch((error) => this.deps.log?.(`connection ${id}: its models: ${errorMessage(error)}`));
    }
  }
}
