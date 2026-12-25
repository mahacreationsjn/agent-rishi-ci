import {
  type BudgetCreate,
  type BudgetPatch,
  type BudgetStopAnswer,
  BudgetsResponse,
  InboxItem,
  ProjectSpend,
  RateLimitsResponse,
  SessionUsage,
  type UsageQuery,
  UsageReport,
  UsageSettingsResponse,
  type UsageSettingsUpdate,
} from "@agent-rishi/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { serverOrigin, useClient } from "@/lib/api";
import { createFetcher } from "@/lib/api/http";
import { useConnectionStore } from "@/stores/connection";
import { mockUsageApi } from "./mock-data";

/** The `/api/usage` endpoints (§12.6). */
export interface UsageApi {
  report(q: UsageQuery): Promise<UsageReport>;
  session(sessionId: string): Promise<SessionUsage>;
  project(projectId: string): Promise<ProjectSpend>;
  limits(): Promise<RateLimitsResponse>;
  budgets(): Promise<BudgetsResponse>;
  settings(): Promise<UsageSettingsResponse>;
  /** The owner's settings as read at their revision; refused (409) if they changed since. */
  saveSettings(settings: UsageSettingsUpdate): Promise<UsageSettingsResponse>;
  /** One budget at a time, on what is stored (§8, F10b). */
  addBudget(budget: BudgetCreate): Promise<UsageSettingsResponse>;
  /** On the revision the budget was read at; refused (409) if the settings changed since. */
  updateBudget(id: string, patch: BudgetPatch, revision: number): Promise<UsageSettingsResponse>;
  removeBudget(id: string, revision: number): Promise<UsageSettingsResponse>;
  /** Answer a budget that stopped work (an Inbox `budget_stop` item). */
  answerBudgetStop(itemId: string, answer: BudgetStopAnswer): Promise<InboxItem>;
  /** URL of the CSV export for a query (downloaded by the browser with the auth cookie). */
  csv(q: UsageQuery): Promise<Blob>;
}

function queryString(q: UsageQuery): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== "") params.set(k, String(v));
  return params.toString();
}

export function createHttpUsageApi(origin: string): UsageApi {
  const http = createFetcher(origin, (code) =>
    useConnectionStore.getState().setAuth(code === "sign_in_required" ? "signin" : "unauthorized"),
  );
  const enc = encodeURIComponent;
  return {
    report: (q) => http.get(`/usage/report?${queryString(q)}`, (v) => UsageReport.parse(v)),
    session: (id) => http.get(`/usage/sessions/${enc(id)}`, (v) => SessionUsage.parse(v)),
    project: (id) => http.get(`/usage/projects/${enc(id)}`, (v) => ProjectSpend.parse(v)),
    limits: () => http.get("/usage/limits", (v) => RateLimitsResponse.parse(v)),
    budgets: () => http.get("/usage/budgets", (v) => BudgetsResponse.parse(v)),
    settings: () => http.get("/usage/settings", (v) => UsageSettingsResponse.parse(v)),
    saveSettings: (settings) =>
      http.call("PUT", "/usage/settings", settings, (v) => UsageSettingsResponse.parse(v)),
    addBudget: (budget) =>
      http.call("POST", "/usage/budgets", budget, (v) => UsageSettingsResponse.parse(v)),
    updateBudget: (id, patch, revision) =>
      http.call("PATCH", `/usage/budgets/${enc(id)}`, { ...patch, revision }, (v) =>
        UsageSettingsResponse.parse(v),
      ),
    removeBudget: (id, revision) =>
      http.call("DELETE", `/usage/budgets/${enc(id)}?revision=${revision}`, undefined, (v) =>
        UsageSettingsResponse.parse(v),
      ),
    answerBudgetStop: (itemId, answer) =>
      http.call("POST", `/inbox/${enc(itemId)}/budget`, answer, (v) => InboxItem.parse(v)),
    csv: async (q) => (await http.raw("GET", `/usage/export.csv?${queryString(q)}`)).blob(),
  };
}

let httpApi: UsageApi | undefined;

/** The usage API for the active client (the mock client gets generated sample data). */
export function useUsageApi(): UsageApi {
  const client = useClient();
  if (client.kind === "mock") return mockUsageApi;
  httpApi ??= createHttpUsageApi(serverOrigin);
  return httpApi;
}

export const usageKeys = {
  all: ["usage"] as const,
  report: (q: UsageQuery) => ["usage", "report", q] as const,
  session: (id: string) => ["usage", "session", id] as const,
  project: (id: string) => ["usage", "project", id] as const,
  limits: ["usage", "limits"] as const,
  budgets: ["usage", "budgets"] as const,
  settings: ["usage", "settings"] as const,
};

export function useUsageReport(q: UsageQuery | null) {
  const api = useUsageApi();
  return useQuery({
    queryKey: q ? usageKeys.report(q) : ["usage", "report", "none"],
    queryFn: () => api.report(q as UsageQuery),
    enabled: q !== null,
    placeholderData: (prev) => prev,
    staleTime: 30_000,
  });
}

export function useSessionUsage(sessionId: string | undefined) {
  const api = useUsageApi();
  return useQuery({
    queryKey: usageKeys.session(sessionId ?? ""),
    queryFn: () => api.session(sessionId ?? ""),
    enabled: Boolean(sessionId),
    staleTime: 10_000,
  });
}

export function useProjectSpend(projectId: string) {
  const api = useUsageApi();
  return useQuery({
    queryKey: usageKeys.project(projectId),
    queryFn: () => api.project(projectId),
    staleTime: 30_000,
  });
}

export function useRateLimits() {
  const api = useUsageApi();
  return useQuery({
    queryKey: usageKeys.limits,
    queryFn: () => api.limits(),
    refetchInterval: 60_000,
  });
}

/**
 * Where each budget stands. Read again every minute too, since usage arriving, a new period or
 * another window changes it without anything happening here.
 */
export function useBudgets() {
  const api = useUsageApi();
  return useQuery({
    queryKey: usageKeys.budgets,
    queryFn: () => api.budgets(),
    refetchInterval: 60_000,
  });
}

export function useUsageSettings() {
  const api = useUsageApi();
  return useQuery({ queryKey: usageKeys.settings, queryFn: () => api.settings() });
}

/**
 * Save usage settings and refresh everything priced or budgeted from them. A save refused
 * because they changed since (409) fetches them again; the caller keeps its draft.
 */
export function useSaveUsageSettings() {
  const api = useUsageApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (settings: UsageSettingsUpdate) => api.saveSettings(settings),
    onSuccess: (data) => {
      queryClient.setQueryData(usageKeys.settings, data);
      void queryClient.invalidateQueries({ queryKey: usageKeys.all });
    },
    onError: () => void queryClient.invalidateQueries({ queryKey: usageKeys.all }),
  });
}

/** A change to one budget (§8, F10b); refreshes settings and statuses either way. */
export function useBudgetChange() {
  const api = useUsageApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (
      change:
        | { add: BudgetCreate }
        | { update: { id: string; patch: BudgetPatch; revision: number } }
        | { remove: { id: string; revision: number } },
    ) =>
      "add" in change
        ? api.addBudget(change.add)
        : "update" in change
          ? api.updateBudget(change.update.id, change.update.patch, change.update.revision)
          : api.removeBudget(change.remove.id, change.remove.revision),
    onSuccess: (data) => queryClient.setQueryData(usageKeys.settings, data),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: usageKeys.all }),
  });
}

/** Answer a budget that stopped work; refreshes budgets, settings and the inbox. */
export function useAnswerBudgetStop() {
  const api = useUsageApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ itemId, answer }: { itemId: string; answer: BudgetStopAnswer }) =>
      api.answerBudgetStop(itemId, answer),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: usageKeys.all });
      void queryClient.invalidateQueries({ queryKey: ["inbox"] });
    },
  });
}
