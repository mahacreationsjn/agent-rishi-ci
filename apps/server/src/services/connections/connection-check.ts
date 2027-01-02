import type { ConnectionLevel, ModelToolCheck } from "@agent-rishi/contracts";
import type { connections } from "../../db/schema";
import { modelChecks, passingCheck } from "./connection-models";
import type { ModelListAuth } from "./model-list";

type Row = typeof connections.$inferSelect;

export function failedCheckValues(level: ConnectionLevel, message: string): Partial<Row> {
  return {
    level,
    verifiedAt: null,
    verifiedBy: null,
    lastCheckOk: false,
    lastCheckMessage: message,
  };
}

/**
 * Keep a connection verified when a model in `modelsJson` has a passing tool-call check (or an
 * answered one while it is already `verifiedBy: "tool-check"`). Null when none qualifies.
 */
function keptByToolCheck(current: Row, modelsJson: string, prefix: string): Partial<Row> | null {
  const after = { ...current, models: modelsJson };
  const kept = current.level === "verified" && current.verifiedBy === "tool-check";
  const passing = passingCheck(after) ?? (kept ? passingCheck(after, true) : null);
  if (!passing) return null;
  return {
    level: "verified",
    verifiedAt: passing.check.at,
    verifiedBy: "tool-check",
    lastCheckOk: true,
    lastCheckMessage:
      passing.check.result === "passed"
        ? `${prefix}; verified: ${passing.model} passed the tool-call check`
        : `${prefix}; verified: the server answered ${passing.model}'s tool-call check`,
    models: modelsJson,
  };
}

/** Decide the connection update when a model list arrived but did not prove the key. */
export function unprovedListValues(
  current: Row,
  opts: {
    modelsJson: string;
    listedMsg: string;
    needsKey: Exclude<ModelListAuth, "required">;
    keyLevel: ConnectionLevel;
    quiet: boolean;
  },
): Partial<Row> | null {
  const kept = keptByToolCheck(current, opts.modelsJson, opts.listedMsg);
  if (kept) return kept;
  if (opts.quiet && opts.needsKey === "unknown") return null;
  const why =
    opts.needsKey === "public"
      ? "This server lists its models without a key, so check a model to test the key."
      : "Couldn't tell whether this server needs a key to list its models, so check a model to test the key.";
  return {
    ...failedCheckValues(opts.keyLevel, `${opts.listedMsg}. ${why}`),
    models: opts.modelsJson,
  };
}

/** Decide the connection update when a server has no models endpoint (HTTP 404/405). */
export function unsupportedListValues(
  current: Row,
  opts: { errorMessage: string; keyLevel: ConnectionLevel },
): Partial<Row> {
  const kept = keptByToolCheck(current, "[]", opts.errorMessage);
  if (kept) return kept;
  return {
    ...failedCheckValues(
      opts.keyLevel,
      `${opts.errorMessage}. Add its model IDs by hand, then check one with the tool-call check.`,
    ),
    models: "[]",
  };
}

/** Decide the connection update after storing a model's tool-call check result. */
export function toolCheckValues(
  current: Row,
  model: string,
  check: ModelToolCheck,
  authRefused: boolean,
): Partial<Row> {
  const checks = modelChecks(current);
  checks.set(model, check);
  const serialized = JSON.stringify(Object.fromEntries(checks));
  const values: Partial<Row> = { modelChecks: serialized };
  if (check.result === "passed" && current.level !== "verified") {
    Object.assign(values, {
      level: "verified",
      verifiedAt: check.at,
      verifiedBy: "tool-check",
      lastCheckAt: check.at,
      lastCheckOk: true,
      lastCheckMessage: `Verified: ${model} passed the tool-call check`,
    });
  } else if (authRefused && !passingCheck({ ...current, modelChecks: serialized })) {
    Object.assign(values, {
      ...failedCheckValues(current.vaultItemId ? "credential_found" : "configured", check.message),
      lastCheckAt: check.at,
    });
  }
  return values;
}
