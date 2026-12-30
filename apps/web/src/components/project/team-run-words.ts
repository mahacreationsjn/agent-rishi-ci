import type { ReportModel, TeamRun } from "@agent-rishi/contracts";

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
  return null;
}

/** A report's model, and how it is known. */
export function reportModelText({ asked, answered, proof }: ReportModel): string {
  const names = answered.length ? answered.join(", ") : (asked ?? "default model");
  const known = { answer: "named by the API", cli: "named by the CLI", asked: "as asked for" };
  return `${names} (${known[proof]})`;
}
