import { CliUpdatesStatus, ProviderCliUpdateResult } from "@agent-rishi/contracts";
import type { Fetcher } from "./http";

/** Agent CLI version checks and updates (`settings.providers.cliUpdates`). */
export interface CliUpdatesApi {
  status(): Promise<CliUpdatesStatus>;
  check(): Promise<CliUpdatesStatus>;
  update(providerId: string): Promise<ProviderCliUpdateResult>;
}

export function httpCliUpdatesApi(http: Fetcher): CliUpdatesApi {
  return {
    status: () => http.get("/providers/updates", (v) => CliUpdatesStatus.parse(v)),
    check: () => http.post("/providers/updates/check", {}, (v) => CliUpdatesStatus.parse(v)),
    update: (providerId) =>
      http.post(`/providers/${encodeURIComponent(providerId)}/update`, {}, (v) =>
        ProviderCliUpdateResult.parse(v),
      ),
  };
}

export function mockCliUpdatesApi(getMode: () => CliUpdatesStatus["mode"]): CliUpdatesApi {
  const status = async (): Promise<CliUpdatesStatus> => ({
    mode: getMode(),
    checking: false,
    lastCheckedAt: new Date().toISOString(),
    entries: [],
  });
  return {
    status,
    check: status,
    update: async (providerId) => ({
      providerId: providerId as ProviderCliUpdateResult["providerId"],
      outcome: "external",
      previousVersion: null,
      version: null,
      ownership: "unknown",
      verified: false,
      authOk: null,
      modelsOk: null,
      message: "Mock mode does not update local CLIs.",
    }),
  };
}
