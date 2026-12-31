import type { FactoryItem, ReviewRisk, ReviewVerdict, Session } from "@agent-rishi/contracts";
import { badRequest } from "../errors";
import type { FactoryContext } from "./context";
import { recheckOf } from "./recheck";
import { type PrComment, prComments } from "./review-comments";
import { assessRisk } from "./review-risk";

/**
 * What `factory_submit_review` asks of an approval (§10.1): proof for each rule, risky changes
 * proved by running them, and an answer to every comment of a trusted person. An approval that
 * leaves one out isn't recorded, and the reviewer submits again. A request for changes or a
 * rejection needs none of it: it names a defect, and the author fixes that.
 */

/** What a rule's text reduces to when two wordings of it are compared. */
const plain = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** The acceptance criteria (1-based) that no entry of the verdict's `rules` covers. */
function uncovered(criteria: readonly string[], verdict: ReviewVerdict): number[] {
  const rules = verdict.rules ?? [];
  return criteria.flatMap((criterion, i) => {
    const wanted = plain(criterion);
    const covered = rules.some(
      (r) => r.criterion === i + 1 || (wanted !== "" && plain(r.rule).includes(wanted)),
    );
    return covered ? [] : [i + 1];
  });
}

const shown = (text: string) => (text.length > 80 ? `${text.slice(0, 79)}…` : text);

/**
 * Why an approval doesn't show enough, or null when it does: every acceptance criterion has an
 * entry in `rules`, there is at least one entry, and none of a risky change's rules was only read.
 */
export function proofGap(
  item: Pick<FactoryItem, "acceptanceCriteria">,
  verdict: ReviewVerdict,
  risk: ReviewRisk,
): string | null {
  if (verdict.verdict !== "approve") return null;
  const missing = uncovered(item.acceptanceCriteria, verdict);
  if (missing.length > 0 || (verdict.rules ?? []).length === 0) {
    const which = missing.map((n) => `${n}. ${shown(item.acceptanceCriteria[n - 1] ?? "")}`);
    return `Not recorded: an \`approve\` shows how each rule was checked. ${
      which.length > 0 ? `Missing in \`rules\`: ${which.join("; ")}.` : "`rules` is empty."
    } List every acceptance criterion and every rule of the spec in \`rules\`, each with \`how\` (\`test\`, \`command\` or \`read_only\`) and its \`evidence\`, then submit again. If one isn't met, submit \`request_changes\`.`;
  }
  if (risk.tier !== "risky") return null;
  const read = (verdict.rules ?? []).filter((r) => r.how === "read_only");
  if (read.length === 0) return null;
  return `Not recorded: this change is risky (${risk.areas.join(", ")}, decided from its changed files and the spec), and reading isn't enough for a rule of a risky change. Run the changed code against: ${read
    .map((r) => shown(r.rule))
    .join(
      "; ",
    )}. Try to break each (a value missing or unknown, an entry gone from a list, a restart in the middle, two at once, a limit reached halfway, the real layouts of each system the spec names). Then submit again with \`how\` \`test\` or \`command\`.`;
}

/**
 * Why an approval leaves a trusted person's comment unanswered, or null when each is answered
 * (and `wrong` with a reason).
 */
export function commentGap(comments: readonly PrComment[], verdict: ReviewVerdict): string | null {
  if (verdict.verdict !== "approve") return null;
  const answers = new Map((verdict.comments ?? []).map((a) => [a.id, a]));
  const open = comments.filter((c) => c.trusted && !answers.has(c.id));
  const unexplained = comments.filter((c) => {
    const a = answers.get(c.id);
    return c.trusted && a?.answer === "wrong" && !a.note?.trim();
  });
  if (open.length === 0 && unexplained.length === 0) return null;
  const list = (cs: readonly PrComment[]) =>
    cs.map((c) => `[${c.id}] ${c.login}: ${shown(c.body)}`).join("; ");
  return `Not recorded: comments of trusted people on the pull request need an answer in \`comments\` (\`fixed\`, \`wrong\` with the reason in \`note\`, or \`follow_up\`, listed in \`followUps\`). ${
    open.length > 0 ? `Unanswered: ${list(open)}. ` : ""
  }${unexplained.length > 0 ? `Without a reason: ${list(unexplained)}. ` : ""}Answer them and submit again.`;
}

/** The files the item's pull request changes; none when GitHub can't say. */
async function changedFiles(ctx: FactoryContext, item: FactoryItem): Promise<string[]> {
  if (!item.pr || !ctx.github.isGithubProject(item.projectId)) return [];
  try {
    return (await ctx.github.prDetails(item.projectId, item.pr.number)).files;
  } catch {
    return [];
  }
}

/**
 * The verdict to record: an approval is checked for proof of each rule and for answers to the
 * comments of trusted people, and carries the risk the server decided. Throws when it falls
 * short. Anything else, and a re-check of a conflict resolution, goes through as it is.
 */
export async function proveVerdict(
  ctx: FactoryContext,
  session: Session,
  verdict: ReviewVerdict,
): Promise<ReviewVerdict> {
  if (verdict.verdict !== "approve" || !session.projectId) return verdict;
  const item = ctx.store.items(session.projectId).find((i) => i.reviewerSessionId === session.id);
  if (!item || (item.review && recheckOf(item))) return verdict;
  const risk = assessRisk(item, await changedFiles(ctx, item));
  const gap =
    proofGap(item, verdict, risk) ?? commentGap((await prComments(ctx, item)) ?? [], verdict);
  if (gap) throw badRequest(gap, "review_proof_missing");
  return { ...verdict, risk };
}
