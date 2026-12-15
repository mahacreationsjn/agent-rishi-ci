import {
  type ConnectionModel,
  type ModelLimits,
  type ModelToolCheck,
  ModelToolCheck as ModelToolCheckSchema,
} from "@agent-rishi/contracts";
import type { connections } from "../../db/schema";
import type { ListedModel } from "./model-list";

/** The models kept on a connection's row: the listed ones, the hand-entered ones, their checks. */
type Row = Pick<typeof connections.$inferSelect, "models" | "manualModels" | "modelChecks">;

/** The published limits of a connection's models, by model id; the rest publish none. */
export function modelLimits(row: Row): Record<string, ModelLimits> {
  return Object.fromEntries(models(row).flatMap((m) => (m.limits ? [[m.id, m.limits]] : [])));
}

function parseList<T>(json: string): T[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/** Each model's last tool-call check, by model id (a `Map`, so any id is a plain key). */
export function modelChecks(row: Pick<Row, "modelChecks">): Map<string, ModelToolCheck> {
  const out = new Map<string, ModelToolCheck>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.modelChecks);
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
  for (const [id, value] of Object.entries(parsed)) {
    const check = ModelToolCheckSchema.safeParse(value);
    if (check.success) out.set(id, check.data);
  }
  return out;
}

/**
 * A model the connection still has whose last tool-call check passed, the latest such. With
 * `answered`, one that failed counts too: the server answered it with this key, which is what
 * keeps a connection verified by the check (a model that fails is still allowed, with a warning).
 */
export function passingCheck(
  row: Row,
  answered = false,
): { model: string; check: ModelToolCheck } | null {
  let best: { model: string; check: ModelToolCheck } | null = null;
  for (const m of models(row)) {
    const check = m.toolCheck;
    const counts = check?.result === "passed" || (answered && check?.result === "failed");
    if (check && counts && (!best || check.at > best.check.at)) best = { model: m.id, check };
  }
  return best;
}

/** Listed models, then hand-entered ones the list doesn't have, each with its last check. */
export function models(row: Row): ConnectionModel[] {
  const checks = modelChecks(row);
  const toolCheck = (id: string) => checks.get(id) ?? null;
  const listed = parseList<ListedModel>(row.models).map((m) => ({
    ...m,
    manual: false,
    toolCheck: toolCheck(m.id),
  }));
  const ids = new Set(listed.map((m) => m.id));
  const manual = parseList<string>(row.manualModels)
    .filter((id) => !ids.has(id))
    .map((id) => ({ id, name: null, manual: true, toolCheck: toolCheck(id) }));
  return [...listed, ...manual];
}
