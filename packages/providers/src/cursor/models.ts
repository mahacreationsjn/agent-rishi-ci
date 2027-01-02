import type { ModelInfo } from "@agent-rishi/contracts";
import type { AcpModel } from "../acp/config";
import { DEFAULT_MODEL_ID } from "../util/model";

const CONFIGURED_MODEL = "The model selected in Cursor's CLI (Cursor's own default)";

/**
 * Until Cursor has listed its models, one entry that leaves the choice to the CLI's own
 * setting. `note` says why the real list is missing when discovery failed.
 */
export function fallbackCursorModels(note?: string): ModelInfo[] {
  return [
    {
      id: DEFAULT_MODEL_ID,
      label: "Default",
      description: note ? `${CONFIGURED_MODEL}. ${note}` : CONFIGURED_MODEL,
      efforts: [],
      isDefault: true,
    },
  ];
}

/**
 * Cursor's models as Agent Rishi lists them: the CLI's default first ("Default" follows whatever
 * the user picked in Cursor), then each model the account can use. Effort levels are separate
 * model ids in Cursor's list, so no model offers efforts of its own.
 */
export function cursorModelInfos(models: readonly AcpModel[]): ModelInfo[] {
  const seen = new Set<string>();
  const out: ModelInfo[] = fallbackCursorModels();
  for (const m of models) {
    if (!m.id || m.id === DEFAULT_MODEL_ID || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push({
      id: m.id,
      label: m.name || m.id,
      ...(m.description ? { description: m.description } : {}),
      efforts: [],
    });
  }
  return out;
}

/**
 * The model list the CLI prints (`grok --list-models` or `agent --list-models`):
 * - Old Cursor format: `<id> - <name>`, the selected one marked `(current)` or `(default)`.
 * - Grok Build format: `Default model: <id>` and bullet lines `  * <id> (default)`.
 * Headings, status lines and blank lines are skipped.
 */
export function parseModelList(text: string): { models: AcpModel[]; current?: string } {
  const models: AcpModel[] = [];
  let current: string | undefined;
  const marked = /\s*\((current|default|selected)\)\s*$/i;
  for (const raw of text.split(/\r?\n/)) {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI colour codes.
    const line = raw.replace(/\x1b\[[0-9;]*m/g, "").trim();
    if (!line) continue;
    const defaultLine = /^default model:\s*([A-Za-z0-9][\w.:/-]*)\s*$/i.exec(line);
    if (defaultLine?.[1]) {
      current ??= defaultLine[1];
      continue;
    }
    const dash = /^(?:[-*•]\s*)?([A-Za-z0-9][\w.:/-]*)\s+[-–—]\s+(.+?)\s*$/.exec(line);
    if (dash?.[1] && dash[2]) {
      if (marked.test(dash[2])) current = dash[1];
      models.push({ id: dash[1], name: dash[2].replace(marked, "").trim() });
      continue;
    }
    const bullet =
      /^[-*•]\s+([A-Za-z0-9][\w.:/-]*)(?:\s*\((current|default|selected)\))?\s*$/i.exec(line);
    if (bullet?.[1]) {
      if (bullet[2]) current = bullet[1];
      models.push({ id: bullet[1], name: bullet[1] });
    }
  }
  return { models, ...(current ? { current } : {}) };
}
