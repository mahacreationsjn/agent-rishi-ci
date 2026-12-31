import type { ConnectionLevel } from "@agent-rishi/contracts";

/** Why a key couldn't be read, in words for the connection's check. */
export class KeyUnavailable extends Error {
  constructor(
    readonly level: ConnectionLevel,
    message: string,
  ) {
    super(message);
  }
}
