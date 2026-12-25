import { randomUUID } from "node:crypto";
import type { Session } from "@agent-rishi/contracts";
import type { ImageEngine } from "@agent-rishi/providers";
import type { EventStore } from "../../events/store";

/**
 * What an image made on an API key counts as. The image APIs don't say what one cost, so this is
 * what their dearest usual size costs, and budgets stop rather too early than too late.
 */
export const IMAGE_COST_USD = 0.25;

/** Puts images made on an API key into the usage ledger; a CLI's own sign-in costs nothing more. */
export function imageLedger(store: EventStore) {
  return (session: Session, engine: ImageEngine, model: string, images: number): void => {
    if (!engine.capabilities.requiresApiKey || images === 0) return;
    store.append([
      {
        type: "usage.video.recorded",
        sessionId: session.id,
        payload: {
          jobId: randomUUID(),
          kind: "image",
          threadId: session.rootThreadId ?? session.id,
          connection: engine.id,
          model,
          submittedAt: new Date().toISOString(),
          costUsd: images * IMAGE_COST_USD,
        },
      },
    ]);
  };
}
