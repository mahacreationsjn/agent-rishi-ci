import type { FactoryItem, ReviewRisk, ReviewRiskArea } from "@agent-rishi/contracts";

/**
 * How risky a change is, for its review (§10.1): decided from the changed files and the spec, so
 * it doesn't depend on what the reviewer notices. A risky change gets a second look at each rule
 * (the reviewer tries to break it by running the changed code) and no approval on reading alone;
 * a change of documentation, tests and notes alone gets a short review.
 */

/** Words in a changed file's path or in the spec that point at an area. */
const AREA_WORDS: Record<ReviewRiskArea, RegExp> = {
  money:
    /\b(budget|cost|price|pricing|billing|spend|spent|quota|paid|payment|free model|fallback|usage)/i,
  permissions: /(permission|approval|\btrust|\bauth|polic(y|ies)|allow-?list|sandbox|\brisk)/i,
  secrets: /(secret|\btoken|credential|keychain|password|api[-_ ]?key|\.env\b)/i,
  data: /(migration|drizzle|\bdelet|\bremov|\bcleanup|rollback|overwrit|archive|backup|\bpurge|data loss|\bprune)/i,
  programs:
    /(\binstall|updater|self-update|\bspawn|\bexec\b|\blaunch|\bshell\b|\bbinary|\bbinaries)/i,
  machines:
    /(\brunner|\bremote|\bworker|\block\b|concurren|\bqueue|websocket|journal|restart|\bparallel)/i,
  time: /(timeout|deadline|\bttl\b|expir|\bretry|backoff|\binterval|time limit|\bdebounce)/i,
};

/** Paths a change of which is documentation, tests or a note: never risky by itself. */
const LOW_RISK_PATH =
  /(\.mdx?$|(^|\/)docs\/|(^|\/)changes\/|(^|\/)tests?\/|\.test\.|\.spec\.|__tests__)/i;

/** The areas a change touches, by its changed files and the spec's and criteria's words. */
export function riskAreas(files: readonly string[], text: string): ReviewRiskArea[] {
  const code = files.filter((f) => !LOW_RISK_PATH.test(f)).join("\n");
  const found = new Set<ReviewRiskArea>();
  for (const [area, words] of Object.entries(AREA_WORDS) as [ReviewRiskArea, RegExp][]) {
    if (words.test(code) || (code !== "" && words.test(text))) found.add(area);
  }
  return [...found];
}

/** What the spec and the acceptance criteria say, for `riskAreas`. */
function specText(item: Pick<FactoryItem, "title" | "acceptanceCriteria" | "investigation">) {
  return [item.title, ...item.acceptanceCriteria, item.investigation?.details ?? ""].join("\n");
}

/**
 * The review a change gets: `light` when every changed file is documentation, a test or a note,
 * `risky` when changed code or the spec touches one of the areas, otherwise `standard`.
 */
export function assessRisk(
  item: Pick<FactoryItem, "title" | "acceptanceCriteria" | "investigation">,
  files: readonly string[],
): ReviewRisk {
  if (files.length > 0 && files.every((f) => LOW_RISK_PATH.test(f))) {
    return { tier: "light", areas: [] };
  }
  const areas = riskAreas(files, specText(item));
  return { tier: areas.length > 0 ? "risky" : "standard", areas };
}

/** What a risky change's reviewer tries, among other things. */
const BREAK_IT = [
  "a value missing or unknown",
  "an entry gone from a list",
  "an alias that moved",
  "a restart in the middle",
  "two at once",
  "a limit reached halfway",
  "the real layouts and formats of each system the spec names (Windows paths and installs among them)",
].join("; ");

/** The brief's part on how much review this change gets. Empty when there are no changed files. */
export function riskBlock(risk: ReviewRisk): string {
  if (risk.tier === "light") {
    return "<review_depth>\nLight: the change is documentation, tests or notes alone. Keep the review short: check that what the text says is true of the code, and stop. Never request changes for style, names or taste.\n</review_depth>";
  }
  if (risk.tier === "standard") {
    return "<review_depth>\nStandard: prove each rule with a test or a command you ran. Never request changes for style, names or taste.\n</review_depth>";
  }
  return [
    "<review_depth>",
    `Risky: the change touches ${risk.areas.join(", ")} (decided by Agent Rishi from the changed files and the spec). Look at each rule twice: first as the author meant it, then try to break it by running the changed code. Try, among other things: ${BREAK_IT}. A rule of this change can't be proved by reading alone: \`read_only\` is refused, so run it.`,
    "</review_depth>",
  ].join("\n");
}
