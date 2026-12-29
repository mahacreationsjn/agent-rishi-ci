import type { Connection } from "@agent-rishi/contracts";
import type { VaultService } from "../vault/vault-service";

/** A connection as it is now: one that lost its key isn't verified, whenever it was checked. */
export function asItIs(
  made: Connection,
  granted: boolean,
  vault: Pick<VaultService, "get">,
  at: string,
): Connection {
  if (granted || made.level !== "verified" || !made.vaultItemId) return made;
  let message =
    "Its key isn't granted for this connection any more. Choose the key again to grant it.";
  try {
    vault.get(made.vaultItemId);
  } catch {
    message = "Its key was deleted from the Vault. Choose another key.";
  }
  return { ...made, level: "configured", verifiedAt: null, lastCheck: { at, ok: false, message } };
}
