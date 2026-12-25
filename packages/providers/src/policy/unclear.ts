import { Unclear } from "./unclear-lines";
import { PosixWalk } from "./unclear-posix";
import { PowerShellWalk } from "./unclear-powershell";

/**
 * Lines the risk classifier can't be sure it reads as their shell does (§11.2). Its lexer
 * (`./shell`) covers the syntax of ordinary work and takes the rest for plain text, which would
 * let the rest hide a command. This pass walks the same line by the shell's own rules and says
 * what in it is outside that: quotes, comments and here-documents that end elsewhere, brace
 * groups that make other words, a shell's own quote and space characters. Such a line asks at Auto
 * and Full, whatever the classifier found in it.
 *
 * It looks only at how a line is divided into words and commands. What the words mean is judged by
 * the classifier's rules.
 */

/** Why a line can't be read for sure. */
export interface UnclearLine {
  reason: string;
  /** The shell refuses such a line and runs nothing of it (a quote that is never closed). */
  refused: boolean;
}

/** Why `src` can't be read for sure in `shell`, or undefined when it can. */
export function unclearLine(src: string, shell: "posix" | "powershell"): UnclearLine | undefined {
  try {
    if (shell === "posix") new PosixWalk(src).list(undefined);
    else new PowerShellWalk(src).walk();
    return undefined;
  } catch (error) {
    if (error instanceof Unclear) return { reason: error.message, refused: error.refused };
    throw error;
  }
}
