import {
  ApiProvider,
  CAPABILITIES,
  type Capability,
  type ModelProfile,
  type ProfileRule,
} from "@agent-rishi/contracts";

/**
 * A model profile as rows to edit (`docs/foundation.md` §5, F7c): each row one rule, in the
 * `allow` part (a capability, or every one) or the `tags` part, with its models as text.
 */
export interface RuleRow {
  key: string;
  part: "allow" | "tags";
  capability: Capability | "*";
  source: string;
  /** The address its connections must have; kept as the file has it. */
  baseUrl?: string;
  /** The model patterns, separated by commas or spaces. */
  models: string;
}

let next = 0;
const newKey = () => {
  next += 1;
  return `r${next}`;
};

export function emptyRow(part: RuleRow["part"]): RuleRow {
  return {
    key: newKey(),
    part,
    capability: part === "allow" ? "*" : "chat",
    source: "*",
    models: "*",
  };
}

/** A profile's rules as rows, in the profile's order. */
export function rowsFromProfile(profile: Pick<ModelProfile, "allow" | "tags">): RuleRow[] {
  const rows: RuleRow[] = [];
  const add = (part: RuleRow["part"], capability: RuleRow["capability"], rules: ProfileRule[]) => {
    for (const r of rules) {
      const { source, baseUrl } = r;
      rows.push({
        key: newKey(),
        part,
        capability,
        source,
        ...(baseUrl ? { baseUrl } : {}),
        models: r.models.join(", "),
      });
    }
  };
  for (const c of ["*", ...CAPABILITIES] as const) add("allow", c, profile.allow[c] ?? []);
  for (const c of CAPABILITIES) add("tags", c, profile.tags[c] ?? []);
  return rows;
}

/** The model patterns a row's text holds. */
export function patternsOf(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((p) => p.trim())
    .filter(Boolean);
}

/**
 * The profile the rows make: rows grouped by part and capability, in order. A row with no
 * source or no model is left out; `"*"` can't be a tag (a tag names one capability).
 */
export function profileFromRows(
  head: { name: string; description: string },
  rows: readonly RuleRow[],
): ModelProfile {
  const allow: ModelProfile["allow"] = {};
  const tags: ModelProfile["tags"] = {};
  for (const row of rows) {
    const models = patternsOf(row.models);
    const source = row.source.trim();
    if (!source || models.length === 0) continue;
    const rule = { source, ...(row.baseUrl ? { baseUrl: row.baseUrl } : {}), models };
    if (row.part === "allow") allow[row.capability] = [...(allow[row.capability] ?? []), rule];
    else if (row.capability !== "*") tags[row.capability] = [...(tags[row.capability] ?? []), rule];
  }
  const description = head.description.trim();
  return {
    version: 1,
    name: head.name.trim(),
    ...(description ? { description } : {}),
    allow,
    tags,
  };
}

/** Sources a rule can name, for the editor's suggestions. */
export function sourceSuggestions(cliIds: readonly string[], connectionNames: readonly string[]) {
  return [
    "*",
    "sign-in",
    ...cliIds.map((id) => `sign-in:${id}`),
    ...ApiProvider.options,
    ...connectionNames.map((n) => `connection:${n}`),
  ];
}

/** A file name from what was typed: lowercase, with anything else as "-" (`ProfileName`). */
export function profileFileName(typed: string): string {
  return typed
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+/, "")
    .slice(0, 64);
}
