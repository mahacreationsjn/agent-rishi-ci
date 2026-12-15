import type { Exec } from "../services/exec";
import type { TargetAdapters } from "./remote-adapter";
import { SshBackend } from "./ssh/backend";
import { WslBackend } from "./wsl/backend";

/** How targets are reached: through `wsl.exe` and `ssh`, unless `given` others (tests). */
export function targetAdapters(
  home: string,
  exec?: Exec,
  given: Partial<TargetAdapters> = {},
): TargetAdapters {
  return {
    wsl: given.wsl ?? new WslBackend({ exec }),
    ssh: given.ssh ?? new SshBackend({ home, exec }),
  };
}
