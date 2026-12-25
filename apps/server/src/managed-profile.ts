import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { ManagedModelProfile } from "@agent-rishi/contracts";

/** Where an administrator puts the model profile of a managed computer (Linux). */
const ADMINISTRATORS: ManagedModelProfile = { directory: "/etc/agent-rishi", name: "department" };

/**
 * The model profile an administrator set for this computer, when there is one: it holds for every
 * server that runs here, whichever program started it, and not only for the edition that names it.
 * Root made it, so a member can't have put it there; `ProfileStore` refuses one others can change.
 */
export function administratorsProfile(
  profile: ManagedModelProfile = ADMINISTRATORS,
  platform: NodeJS.Platform = process.platform,
): ManagedModelProfile | undefined {
  if (platform !== "linux") return undefined;
  const file = lstatSync(join(profile.directory, `${profile.name}.yaml`), {
    throwIfNoEntry: false,
  });
  return file ? profile : undefined;
}
