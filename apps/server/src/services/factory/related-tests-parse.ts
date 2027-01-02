import type { FactoryTuning, Project, RelatedTestRunnerId } from "@agent-rishi/contracts";
import type { FactoryContext } from "./context";
import type { FactoryPr } from "./github-port";

/** Pure helpers for parsing and formatting related-test output and prompts. */

export const ANSI = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, "g");
const ENV_FAILURE =
  /\b(ENOENT|EACCES|ECONNREFUSED|ERR_PNPM_[A-Z_]+|unknown[_ ]command|unsupported|not implemented|runner is not connected|cannot find module)\b/i;

/** Whether a failure message indicates an environment/runner problem rather than a test defect. */
export function isRelatedEnvFailure(text: string): boolean {
  return ENV_FAILURE.test(text);
}

/** Extract failing test file or test names from Vitest or Jest output (ANSI stripped). */
export function parseFailingTests(runner: RelatedTestRunnerId, output: string, max = 10): string[] {
  const clean = output.replace(ANSI, "");
  const found = new Set<string>();
  const failFile = /^[ \t]*FAIL[ \t]+(?:\S+[ \t]+)?([^\s]+\.(?:test|spec)\.[cm]?[jt]sx?)/gm;
  for (const m of clean.matchAll(failFile)) if (m[1]) found.add(m[1].replaceAll("\\", "/"));
  if (found.size === 0) {
    const lineRe = runner === "vitest" ? /^\s*[×✗]\s+(.+?)\s*$/gm : /^\s*●\s+(.+?)\s*$/gm;
    for (const m of clean.matchAll(lineRe)) if (m[1]) found.add(m[1].trim());
  }
  return [...found].slice(0, max);
}

export function fileWord(n: number): string {
  return `${n} related test ${n === 1 ? "file" : "files"}`;
}

export function shortText(text: string, max = 300): string {
  const cleaned = text.replace(ANSI, "").trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

/** Format the related test files list for a builder revise prompt. */
export function formatRelatedTestsPromptBlock(info: {
  testFiles: readonly string[];
  failingTests: readonly string[];
}): string {
  const parts: string[] = [];
  if (info.failingTests.length > 0) {
    parts.push(`Failing related tests: ${info.failingTests.join(", ")}`);
  }
  if (info.testFiles.length > 0) {
    const shown = info.testFiles.slice(0, 30);
    const more = info.testFiles.length - shown.length;
    parts.push(
      `Related test files (${info.testFiles.length}):\n${shown.map((f) => `- \`${f}\``).join("\n")}${more > 0 ? `\n- …and ${more} more` : ""}`,
    );
  }
  return parts.join("\n");
}

/** Whether CI exists on the repository (used to decide defer-to-CI vs run-anyway). */
export async function repoHasCi(
  ctx: FactoryContext,
  project: Project,
  pr: FactoryPr,
  tuning: FactoryTuning,
): Promise<boolean> {
  if (pr.checks !== "none") return true;
  if (!tuning.requireCi) return false;
  const actions = await ctx.github.actionsAvailable(project.id).catch(() => null);
  return actions !== false;
}
