import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type {
  CheckedCitation,
  Citation,
  EvidenceMark,
  RoleTemplateFile,
  TeamReport,
  ToolCallItem,
} from "@agent-rishi/contracts";
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { items } from "../../db/schema";
import { MCP_SERVER_NAME } from "../../mcp/prompt";

/** What a report cites, against what its session opened (`docs/research-quality-design.md` §6). */

/** How a citation looks from its session: nothing the model says about it counts. */
export type CitationLook = (ref: string) => EvidenceMark;

/** A bigger file isn't counted: its lines are taken as they are cited. */
const MAX_COUNTED_BYTES = 10 * 1024 * 1024;
/** The most citations named when a role is asked again. */
const NAMED = 10;

interface Place {
  /** As the project knows it: relative, with forward slashes. */
  path: string;
  start: number | null;
  end: number;
}

const slashes = (path: string) => path.replaceAll("\\\\", "/").replaceAll("\\", "/");
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Text as it is compared: forward slashes, small letters, the session's folder left out. */
function inFolder(cwd: string): (text: string) => string {
  const folder = `${slashes(cwd).toLowerCase().replace(/\/+$/, "")}/`;
  return (text) => slashes(text).toLowerCase().replaceAll(folder, "");
}

/** An address without what names no other page: its scheme, its fragment, a last slash. */
function address(url: string): string | null {
  if (!/^https?:\/\//i.test(url)) return null;
  try {
    const { host, pathname, search } = new URL(url);
    return `${host}${pathname.replace(/\/+$/, "")}${search}`;
  } catch {
    return null;
  }
}

/** What Agent Rishi's browser answers (`mcp/tools/browser.ts`): where it went, what it showed. */
const WENT = /^Navigated to (\S+?)(?: \(HTTP (\d+)\))?\.\n/;
const SHOWED = /^Tab .* - (\S+)(?:\n|$)/;
/** Claude Code calls a fetch completed that got an error page, and says so in its answer. */
const NO_PAGE = /^The server returned HTTP [45]\d\d/;

/**
 * The pages a session read, in the order of its calls: fetched, or shown by Agent Rishi's browser.
 * A search reads none, nor does going to a page without looking at it. That a call was completed
 * says little: Codex says it of any address, and never what came back. So a page counts when the
 * call shows what it got, and for the browser, when the browser's own answer names the page.
 */
function pagesRead(calls: readonly ToolCallItem[]): Set<string> {
  const read = new Set<string>();
  const failed = new Set<string>();
  const movedTo = new Map<string, string>();
  for (const call of calls) {
    const text = call.output?.text ?? "";
    if (call.toolKind === "web" && text.trim() && !NO_PAGE.test(text)) {
      read.add(address(call.url ?? "") ?? "");
    }
    if (call.toolKind !== "mcp" || call.server !== MCP_SERVER_NAME) continue;
    if (call.tool === "browser_navigate") {
      const [, url = "", status] = WENT.exec(text) ?? [];
      const page = address(url);
      if (!page) continue;
      if (Number(status) >= 400) failed.add(page);
      else failed.delete(page);
      const input = call.input as { url?: unknown; Arguments?: { url?: unknown } } | null;
      const asked = address(String(input?.url ?? input?.Arguments?.url ?? ""));
      if (asked) movedTo.set(asked, page);
    } else if (call.tool === "browser_snapshot") {
      const page = address(SHOWED.exec(text)?.[1] ?? "");
      if (page && !failed.has(page)) read.add(page);
    }
  }
  for (const [asked, page] of movedTo) if (read.has(page)) read.add(asked);
  read.delete("");
  return read;
}

/** A call as it is compared: what it was aimed at and what it printed, in plain form. */
interface Shown {
  call: ToolCallItem;
  target: string;
  text: string;
}

function shownBy(call: ToolCallItem, plain: (text: string) => string): Shown[] {
  const kind = call.toolKind;
  if (kind !== "file_read" && kind !== "search" && kind !== "command") return [];
  const target = plain((kind === "command" ? call.command : call.path) ?? "");
  const text = kind === "file_read" ? "" : plain(call.output?.text ?? "");
  return [{ call, target: kind === "command" ? target : target.replace(/^\.\//, ""), text }];
}

/** Whether a call showed the place: the file itself, or the cited lines in what it printed. */
function showed({ call, target, text }: Shown, place: Place): boolean {
  const { start, end } = place;
  const within = (line: number) => start === null || (line >= start && line <= end);
  const path = place.path.toLowerCase();
  if (call.toolKind === "file_read") {
    const [from, to] = [call.startLine ?? 1, call.endLine ?? Number.POSITIVE_INFINITY];
    return target === path && (start === null || (start <= to && end >= from));
  }
  // Most calls have nothing to do with the place: no more than this for them.
  if (!text.includes(path) && !target.includes(path)) return false;
  const file = `(?:^|\\n)\\s*["']?(?:\\./)?${escaped(path)}`;
  const numbers = (from: string, pattern: RegExp) =>
    [...from.matchAll(pattern)].map((m) => Number(m[1]));
  // `path:12:text`, and `path` on a line of its own with `12:text` below.
  const direct = numbers(text, new RegExp(`${file}[:-](\\d+)[:-]`, "g"));
  const below = new RegExp(`${file}:?\\n((?:\\s*(?:line )?\\d+[:-].*(?:\\n|$))+)`).exec(text)?.[1];
  const lines = [...direct, ...numbers(below ?? "", /^\s*(?:line )?(\d+)[:-]/gm)];
  if (lines.length) return lines.some(within);
  const named =
    call.toolKind === "search"
      ? target === path
      : new RegExp(`(?:^|[\\s"'=(,])(?:\\./)?${escaped(path)}(?=$|[\\s"'),;|])`).test(target);
  const printed = text.split("\n").filter((line) => line.trim() && line.trim() !== "--");
  if (!named) return false;
  // Lines of other files: this one was looked through as well, and had none.
  if (printed.some((line) => /^\s*[^\s:]+\.\w+[:-]\d+[:-]/.test(line))) return false;
  const numbered = printed.map((line) => /^\s*(\d+)[:-]/.exec(line)?.[1]);
  return numbered.every(Boolean) ? numbered.some((line) => within(Number(line))) : true;
}

/** Looks a session's citations up: `calls` are its finished tool calls, `cwd` where it worked. */
export function citationLook(cwd: string, calls: readonly ToolCallItem[]): CitationLook {
  const done = calls.filter(({ status }) => status === "completed");
  const pages = pagesRead(done);
  const plain = inFolder(cwd);
  const shown = done.flatMap((call) => shownBy(call, plain));
  // A session in WSL, in a container or on another computer has its files elsewhere.
  const here = existsSync(cwd);
  const counted = new Map<string, number | null>();
  /**
   * How many lines the project's file has; null: there is no such file in it. Only a plain file
   * is read: anything else (a pipe, say) could keep the server waiting.
   */
  const linesOf = (path: string): number | null => {
    const known = counted.get(path);
    if (known !== undefined) return known;
    let lines: number | null = null;
    try {
      const file = realpathSync(join(cwd, path));
      const inside = relative(realpathSync(cwd), file);
      const stat = statSync(file);
      if (inside && !inside.startsWith("..") && !isAbsolute(inside) && stat.isFile()) {
        lines =
          stat.size > MAX_COUNTED_BYTES
            ? Number.POSITIVE_INFINITY
            : readFileSync(file, "utf8").split("\n").length;
      }
    } catch {
      // Not there.
    }
    counted.set(path, lines);
    return lines;
  };
  return (ref) => {
    const given = ref.trim().replace(/^[`"']+|[`"']+$/g, "");
    const page = address(given);
    if (page) return pages.has(page) ? "opened" : "not_opened";
    const [, named = "", colon, colonEnd, hash, hashEnd] =
      /^(.*?)(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L?(\d+))?)?$/.exec(given) ?? [];
    const folder = `${slashes(cwd).replace(/\/+$/, "")}/`;
    const whole = slashes(named);
    const path = (
      whole.toLowerCase().startsWith(folder.toLowerCase()) ? whole.slice(folder.length) : whole
    ).replace(/^\.\//, "");
    const start = Number(colon ?? hash) || null;
    const lines = here ? linesOf(path) : Number.POSITIVE_INFINITY;
    if (!path || lines === null || (start !== null && start > lines)) return "not_found";
    const place = { path, start, end: Number(colonEnd ?? hashEnd) || (start ?? 0) };
    return shown.some((one) => showed(one, place)) ? "opened" : "not_opened";
  };
}

/** `citationLook` for a stored session, whose tool calls are read once something is looked up. */
export function sessionLook(db: Db, session: { id: string; cwd: string }): CitationLook {
  let look: CitationLook | undefined;
  return (ref) => {
    look ??= citationLook(
      session.cwd,
      db
        .select({ data: items.data })
        .from(items)
        .where(and(eq(items.sessionId, session.id), eq(items.kind, "tool_call")))
        .orderBy(asc(items.position))
        .all()
        .flatMap(({ data }) => (data.kind === "tool_call" ? [data] : [])),
    );
    return look(ref);
  };
}

type Field = RoleTemplateFile["report"][number];
const cites = (role: RoleTemplateFile) => role.report.filter(({ type }) => type === "evidence");

/** What a role is told about its citations. */
export function citationRules(role: RoleTemplateFile): string[] {
  const browses = role.rights.some((right) => right === "use-web" || right === "use-browser");
  return cites(role).map(({ name, minOpened, web }) => {
    const needs = [
      ...(minOpened ? [`at least ${minOpened} places you opened`] : []),
      ...(web ? [`at least ${web.min} web pages you opened`] : []),
      ...(web?.hosts.length ? [`one each from ${web.hosts.join(", ")}`] : []),
    ];
    return [
      `Cite in "${name}": each entry is a claim and its ref, a place in the project (\`src/a.ts:10-20\`, the path from its root) or a web address.`,
      "Open each place itself in this session before you cite it. Agent Rishi compares every ref with what you opened and marks it for the next reader.",
      ...(web ? ["A web page counts when a tool showed you its text."] : []),
      ...(web && browses
        ? [
            "Where your own web tool doesn't show Agent Rishi what it got (Codex's doesn't), use browser_navigate and then browser_snapshot.",
          ]
        : []),
      ...(needs.length ? [`"${name}" needs ${needs.join(", ")}.`] : []),
    ].join(" ");
  });
}

const isFrom = (ref: string, host: string) => {
  const from = address(ref)?.split("/")[0]?.split(":")[0] ?? "";
  return from === host || from.endsWith(`.${host}`);
};

/** What is wrong with a field's citations, in words for the role, or null. */
function problemOf({ name, minOpened = 0, web }: Field, all: CheckedCitation[]): string | null {
  const refs = (mark: EvidenceMark) => [
    ...new Set(all.filter((entry) => entry.mark === mark).map(({ ref }) => ref.trim())),
  ];
  const list = (which: string[]) =>
    `${which.slice(0, NAMED).join(", ")}${which.length > NAMED ? ` and ${which.length - NAMED} more` : ""}`;
  const [opened, missed, missing] = [refs("opened"), refs("not_opened"), refs("not_found")];
  const pages = opened.filter((ref) => address(ref));
  const absent = (web?.hosts ?? []).filter((host) => !pages.some((ref) => isFrom(ref, host)));
  const wrong = [
    ...(missing.length ? [`These refs are not in the project: ${list(missing)}.`] : []),
    ...(opened.length < minOpened
      ? [`You opened ${opened.length} of the places ${name} cites, and ${minOpened} are needed.`]
      : []),
    ...(web && pages.length < web.min
      ? [`You opened ${pages.length} of the web pages ${name} cites, and ${web.min} are needed.`]
      : []),
    ...(absent.length ? [`Of the pages you opened, none is from ${absent.join(", ")}.`] : []),
  ];
  if (!wrong.length) return null;
  return [...wrong, ...(missed.length ? [`Cited but not opened: ${list(missed)}.`] : [])].join(" ");
}

/** A report whose citations don't hold, in words for the role that is asked again. */
export class CitationError extends Error {}

/** The report's fields with every citation marked. Throws `CitationError` when they don't hold. */
export function checkCitations(
  role: RoleTemplateFile,
  fields: Record<string, unknown>,
  look: CitationLook = () => "not_opened",
): Record<string, unknown> {
  const checked = { ...fields };
  const wrong: string[] = [];
  for (const field of cites(role)) {
    const entries = fields[field.name] as Citation[] | undefined;
    if (!entries) continue;
    const marked = entries.map(({ claim, ref }) => ({ claim, ref, mark: look(ref) }));
    checked[field.name] = marked;
    const problem = problemOf(field, marked);
    if (problem) wrong.push(problem);
  }
  if (wrong.length) throw new CitationError(wrong.join(" "));
  return checked;
}

const WORDS: Record<EvidenceMark, string> = {
  opened: "opened",
  not_opened: "not opened",
  not_found: "not found",
};
export const citationText = ({ claim, ref, mark }: CheckedCitation) =>
  `[${WORDS[mark]}] ${claim} (${ref})`;

/** A report field as people read it. */
export function fieldText(name: string, value: TeamReport["fields"][string]): string {
  if (!Array.isArray(value)) return `${name}: ${value}`;
  const opened = value.filter(({ mark }) => mark === "opened").length;
  const all = `${name}: ${value.length} citations, ${opened} opened`;
  return [all, ...value.map((entry) => `- ${citationText(entry)}`)].join("\n");
}
