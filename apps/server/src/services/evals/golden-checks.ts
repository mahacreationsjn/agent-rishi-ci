import { existsSync, readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { GoldenGradingCheck } from "@agent-rishi/contracts";
import { runTool } from "../exec";
import type { CommandCheckRunner } from "./golden-runner";

/** How a golden task's checks run in a snapshot (docs/evals.md). */

const COMMAND_TIMEOUT_MS = 15 * 60_000;

/** A path inside `root`, or null for one that leaves it. */
function inside(root: string, target: string): string | null {
  const base = resolve(root);
  const full = resolve(base, target);
  return full === base || full.startsWith(`${base}${sep}`) ? full : null;
}

/** `file_exists`, and `symbol_check` (`path::text`: the file holds the text). */
export function checkTarget(
  check: GoldenGradingCheck,
  root: string,
): { passed: boolean; detail: string } {
  const at = check.target.indexOf("::");
  const file = check.kind === "symbol_check" && at >= 0 ? check.target.slice(0, at) : check.target;
  const symbol = check.kind === "symbol_check" && at >= 0 ? check.target.slice(at + 2) : "";
  const full = inside(root, file);
  if (!full || !existsSync(full)) return { passed: false, detail: `Missing ${file}` };
  if (!symbol) return { passed: true, detail: `Found ${file}` };
  return readFileSync(full, "utf8").includes(symbol)
    ? { passed: true, detail: `${file} has ${symbol}` }
    : { passed: false, detail: `${symbol} not found in ${file}` };
}

/** The command a check runs, from the snapshot's root. */
function commandFor(check: GoldenGradingCheck): string[] {
  switch (check.kind) {
    case "vitest":
      return ["exec", "vitest", "run", check.target];
    case "typecheck":
      return ["exec", "tsc", "--noEmit", "-p", check.target];
    case "lint":
      return ["exec", "biome", "check", check.target];
    default:
      throw new Error(`${check.kind} is not a command check`);
  }
}

/** `vitest`, `typecheck` and `lint` checks, through pnpm in the snapshot. */
export const runCommandCheck: CommandCheckRunner = async (check, root) => {
  if (check.target.startsWith("-") || !inside(root, check.target)) {
    return { passed: false, detail: `${check.target} is outside the project` };
  }
  // Vitest passes a run that finds no test file (`passWithNoTests`).
  if (check.kind === "vitest" && !existsSync(resolve(root, check.target))) {
    return { passed: false, detail: `Missing ${check.target}` };
  }
  const res = await runTool("pnpm", commandFor(check), {
    cwd: root,
    timeoutMs: COMMAND_TIMEOUT_MS,
    env: { ...process.env, CI: "1" },
  });
  if (res.code === 0) return { passed: true, detail: `${check.kind} passed` };
  const tail = `${res.stdout}\n${res.stderr}`.trim().split("\n").slice(-5).join("\n");
  return { passed: false, detail: `${check.kind} failed:\n${tail}` };
};
