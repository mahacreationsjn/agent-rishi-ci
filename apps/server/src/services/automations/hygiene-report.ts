import { analyzePrDiffQuality, isSourceFile } from "@agent-rishi/contracts";
import { gitTrustArgs } from "@agent-rishi/providers";
import { errorMessage } from "../errors";
import { runTool } from "../exec";
import { splitPatch } from "../workbench/diff-files";
import type { FireRequest } from "./executor";

/**
 * `{{hygiene.report}}` (§10): what the last week's changes added that a tidy-up should look at
 * (TODOs and suppressed checks, repeated blocks, long files), found from the diff without a
 * model. The hygiene sweep's agent starts from it instead of searching the whole project.
 */

const DAYS = 7;
const LONG_FILE_LINES = 400;
/** Most findings in a prompt; the rest are counted. */
const MAX_FINDINGS = 40;
const MAX_DIFF_BYTES = 8 * 1024 * 1024;
/** Git's name for "nothing": what a project younger than a week is compared with. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const PLACEHOLDER = /\{\{\s*hygiene\.report\s*\}\}/;

/** The request with the report in its values, when its prompt asks for one. */
export async function withHygieneReport(req: FireRequest, now: Date): Promise<FireRequest> {
  const { action } = req.automation;
  if (action.type !== "start_session" || !PLACEHOLDER.test(action.prompt)) return req;
  const report = await hygieneReport(req.project, now).catch(
    (error) => `The last ${DAYS} days' changes couldn't be read (${errorMessage(error)}).`,
  );
  return { ...req, vars: { ...req.vars, "hygiene.report": report } };
}

async function hygieneReport(project: FireRequest["project"], now: Date): Promise<string> {
  const git = async (...args: string[]) => {
    const res = await runTool("git", ["-C", project.path, ...gitTrustArgs(), ...args], {
      timeoutMs: 60_000,
      maxOutput: MAX_DIFF_BYTES,
    });
    if (res.code !== 0) throw new Error(res.stderr.trim().split("\n")[0] || "git failed");
    return res.stdout;
  };
  const branch = project.defaultBranch ? `refs/heads/${project.defaultBranch}` : "HEAD";
  const head = await git("rev-parse", "--verify", branch)
    .catch(() => git("rev-parse", "--verify", "HEAD"))
    .then((out) => out.trim());
  const since = new Date(now.getTime() - DAYS * 24 * 3_600_000).toISOString();
  const base = (await git("rev-list", "-1", `--before=${since}`, head)).trim() || EMPTY_TREE;

  const diff = await git(
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    base,
    head,
  );
  const patches = [...splitPatch(diff)].filter(([path]) => isSourceFile(path));
  if (patches.length === 0) return `No code changed in the last ${DAYS} days.`;

  const details = analyzePrDiffQuality(
    patches.map(([path, patch]) => ({ path, patch })),
  ).findings.map((f) => f.detail);
  // Against nothing, every line of a file is an added one: its length.
  const sizes = await git("diff", "--numstat", "-z", "--no-renames", EMPTY_TREE, head);
  const changed = new Set(patches.map(([path]) => path));
  for (const entry of sizes.split("\0")) {
    const [added, , path] = entry.split("\t");
    if (path && changed.has(path) && Number(added) >= LONG_FILE_LINES) {
      details.push(`\`${path}\` has ${added} lines`);
    }
  }
  const files = `${patches.length} code ${patches.length === 1 ? "file" : "files"} changed in the last ${DAYS} days`;
  if (details.length === 0) return `${files}; nothing stood out.`;
  const more = details.length - MAX_FINDINGS;
  return [
    `${files}. Found in them:`,
    ...details.slice(0, MAX_FINDINGS).map((d) => `- ${d}`),
    ...(more > 0 ? [`- and ${more} more`] : []),
  ].join("\n");
}
