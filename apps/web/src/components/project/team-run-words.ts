import type { ReportContext, ReportModel, TeamReport, TeamRun } from "@agent-rishi/contracts";

/** What a run waits for, in words, where its status alone doesn't say it. */
export function teamRunReason({ reason }: Pick<TeamRun, "reason">): string | null {
  if (!reason) return null;
  if (reason === "review_limit") return "Review limit reached. Add context or resume when ready.";
  if (reason === "invalid_report") {
    return "The role's answer wasn't the report its file declares. Add context or resume to ask it again.";
  }
  if (reason === "parallel_validation_failed") {
    return "Not every validator gave its report. Resume to ask only those again.";
  }
  if (reason.startsWith("Declared ")) return reason;
  if (reason === "evidence_not_opened") {
    return "The role cited places it hadn't opened, or that don't exist, also when asked again. Its report wasn't used. Add context or resume to ask it again.";
  }
  if (reason === "background_changed") {
    return "The background files kept for this run aren't the ones it began with. Start the team again.";
  }
  if (reason === "input_lost") {
    return "The role's input didn't fit its model: it was lost when the context was compacted, so its report wasn't used. Give it less, by naming the fields it needs.";
  }
  const [code, asked = "", ...rest] = reason.split(":");
  const others = rest.join(":").split(",").join(", ");
  if (code === "exact_model_unavailable") {
    return `The role runs on one exact model only, which can't run now: ${reason.slice(code.length + 1)}`;
  }
  if (code === "other_model_answered") {
    return `The role is meant for ${asked}, but ${others} answered. Its report wasn't used.`;
  }
  if (code === "model_not_proven") {
    return `The role's file asks for proof that ${asked} answered, and there was none. Its report wasn't used.`;
  }
  if (code === "input_too_large") {
    const [most, each = ""] = rest;
    const sizes = each
      .split(",")
      .filter(Boolean)
      .map((one) => {
        const at = one.lastIndexOf("=");
        return `${one.slice(0, at)} ${number(one.slice(at + 1))}`;
      });
    const from = sizes.length ? ` Its inputs: ${sizes.join(", ")}.` : "";
    return `Nothing was sent: the role's input is about ${number(asked)} tokens, and its model has room for ${number(most)} beside its own work.${from}`;
  }
  return null;
}

const number = (digits = "") => Number(digits).toLocaleString("en-US");

/** What a report's session had in front of it, when there is something to say. */
export function reportContextText({ window, compacted }: ReportContext): string | null {
  const said = [
    window === null ? "input size not checked" : null,
    compacted === "reading" ? "compacted while reading" : null,
  ].filter(Boolean);
  return said.length ? said.join(", ") : null;
}

/** How much of what a report cites its session opened; null when it cites nothing. */
export function citationsText(fields: TeamReport["fields"]): string | null {
  const all = Object.values(fields).flatMap((value) => (Array.isArray(value) ? value : []));
  if (!all.length) return null;
  return `${all.filter(({ mark }) => mark === "opened").length} of ${all.length} citations opened`;
}

/** A report's model, and how it is known. */
export function reportModelText({ asked, answered, proof }: ReportModel): string {
  const names = answered.length ? answered.join(", ") : (asked ?? "default model");
  const known = { answer: "named by the API", cli: "named by the CLI", asked: "as asked for" };
  return `${names} (${known[proof]})`;
}
