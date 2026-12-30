import { isAbsolute, relative, resolve } from "node:path";

/**
 * True when `child` is `dir` itself or somewhere inside it. Between two drives, or a drive and a
 * network folder (a project in WSL), `relative` knows no way and gives `child` whole.
 */
export function isInside(dir: string, child: string): boolean {
  const rel = relative(resolve(dir), resolve(child));
  return rel === "" || (!/^\.\.(?:[\\/]|$)/.test(rel) && !isAbsolute(rel));
}
