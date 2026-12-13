import { describe, expect, it } from "vitest";
import { probeWindowsAppContainer, probeWindowsLocal } from "../src/execution/sandbox-probe";

describe("Server Windows Sandbox Probe (Track C)", () => {
  it("keeps probeWindowsLocal honest as app_guard_only degraded", () => {
    const cap = probeWindowsLocal();
    expect(cap.status).toBe("degraded");
    expect(cap.isolationLevel).toBe("app_guard_only");
    expect(cap.platform).toBe("win32");
  });

  it("fails closed in probeWindowsAppContainer when experimental flag is off", async () => {
    const cap = await probeWindowsAppContainer({ experimental: false });
    expect(cap.status).toBe("degraded");
    expect(cap.isolationLevel).toBe("app_guard_only");
  });
});
