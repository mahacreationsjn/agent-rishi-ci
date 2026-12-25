import { str } from "../util/text";
import type { AcpSessionUpdate } from "./protocol";

/** A failed child's message, when the update carries one. */
export function errorOf(update: AcpSessionUpdate): string | undefined {
  const error = (update as { error?: unknown }).error;
  return (
    str(update, "message") ??
    str(error, "message") ??
    (typeof error === "string" ? error : undefined)
  );
}

/** Vendor details of an update: the first `_meta.<vendor>` object, else `_meta` itself. */
export function vendorMeta(update: AcpSessionUpdate): Record<string, unknown> | undefined {
  const meta = (update as { _meta?: unknown })._meta;
  if (!meta || typeof meta !== "object") return undefined;
  const nested = Object.values(meta).find((v) => v && typeof v === "object" && !Array.isArray(v));
  return (nested ?? meta) as Record<string, unknown>;
}

export function firstStr(records: unknown[], keys: string[]): string | undefined {
  for (const record of records) {
    for (const key of keys) {
      const value = str(record, key)?.trim();
      if (value) return value;
    }
  }
  return undefined;
}

/** A subagent type: a name, or `{ custom: name }`; `unspecified` is no type. */
export function agentTypeOf(value: unknown): string | undefined {
  const name = typeof value === "string" ? value : str(value, "custom");
  return name?.trim() && name !== "unspecified" ? name.trim() : undefined;
}
