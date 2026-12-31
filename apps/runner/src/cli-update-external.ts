import { realpathSync } from "node:fs";
import path from "node:path";
import type { CliUpdateSpec } from "@agent-rishi/providers";
import type { ProcessRow } from "./process/inside";
import { processTable } from "./process/table";

export interface ExternalProcessCheckOptions {
  /** Override process table reader (tests). */
  readTable?: () => Promise<ProcessRow[]>;
  /** Process ids belonging to Agent Rishi itself (default: `[process.pid]`). */
  ignorePids?: ReadonlySet<number>;
  platform?: NodeJS.Platform;
  realpath?: (file: string) => string;
}

function normPath(file: string, win: boolean): string {
  return (win ? path.win32.normalize(file) : path.posix.normalize(file))
    .replace(/\\/g, "/")
    .toLowerCase();
}

function safeRealpath(file: string, realpath: (f: string) => string): string {
  try {
    return realpath(file);
  } catch {
    return file;
  }
}

/**
 * Pure matcher: true when `row` looks like an instance of the CLI at `executablePath` running
 * outside Agent Rishi. Command lines are only inspected in memory and never logged or returned.
 */
export function processMatchesCli(
  row: ProcessRow,
  executablePath: string,
  opts: {
    win: boolean;
    realpath: (f: string) => string;
    ignorePids: ReadonlySet<number>;
  },
): boolean {
  if (opts.ignorePids.has(row.pid)) return false;
  const targets = new Set([
    normPath(executablePath, opts.win),
    normPath(safeRealpath(executablePath, opts.realpath), opts.win),
  ]);

  if (row.exe) {
    const exe = normPath(row.exe, opts.win);
    const exeReal = normPath(safeRealpath(row.exe, opts.realpath), opts.win);
    if (targets.has(exe) || targets.has(exeReal)) return true;
  }

  // Node scripts / .cmd shims may appear as `node <script>` in `commandLine`.
  if (row.commandLine) {
    const cmdLower = row.commandLine.replace(/\\/g, "/").toLowerCase();
    for (const target of targets) {
      if (!target) continue;
      if (cmdLower.includes(target)) return true;
    }
  }
  return false;
}

/**
 * Check whether an external process (e.g. in the user's own terminal) is running this CLI.
 * Never logs or returns command lines (they may hold secrets). Returns `false` if the OS
 * process table cannot be read.
 */
export async function hasExternalCliProcess(
  _spec: CliUpdateSpec,
  executablePath: string | null,
  opts: ExternalProcessCheckOptions = {},
): Promise<boolean> {
  if (!executablePath) return false;
  const win = (opts.platform ?? process.platform) === "win32";
  const realpath = opts.realpath ?? realpathSync;
  const ignorePids = opts.ignorePids ?? new Set([process.pid]);
  const readTable = opts.readTable ?? processTable;

  let rows: ProcessRow[];
  try {
    rows = await readTable();
  } catch {
    return false;
  }
  return rows.some((row) => processMatchesCli(row, executablePath, { win, realpath, ignorePids }));
}
