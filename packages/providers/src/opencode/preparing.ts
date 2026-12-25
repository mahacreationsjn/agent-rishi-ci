import type { UserInput } from "@agent-rishi/contracts";

/**
 * A turn OpenCode doesn't have yet. Stop ends one that is `preparing` at once (`ended`), and one
 * that is `sending` once OpenCode has answered (`stop`).
 */
export interface Preparing {
  turnId: string;
  input?: UserInput;
  state: "preparing" | "sending" | "stop" | "ended";
}

export const stopped = (pending: Preparing): boolean =>
  pending.state === "stop" || pending.state === "ended";
