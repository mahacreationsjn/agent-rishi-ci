import { readlinkSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * Path checks follow links (§11.2): a link in the worktree (`out -> ~/.bashrc`) makes a write
 * through it a write of what it points at. The checks compare names first; this then compares the
 * real files, for paths of the computer the check runs on.
 */

/** `p`'s real path, or undefined when it can't be read. */
export const realpath = (p: string): string | undefined => {
  try {
    return realpathSync.native(p);
  } catch {
    return undefined;
  }
};

function linkTarget(p: string): string | undefined {
  try {
    return readlinkSync(p);
  } catch {
    return undefined;
  }
}

/** `abs` with links resolved, as far as its parts exist; the rest is joined on as written. */
export function realPath(abs: string, p: path.PlatformPath = path): string {
  const rest: string[] = [];
  let dir = abs;
  let links = 0;
  for (;;) {
    try {
      return p.join(realpathSync.native(dir), ...rest.reverse());
    } catch {
      const parent = p.dirname(dir);
      // A link whose target isn't there yet: a write through it makes the target.
      const target = links < 40 ? linkTarget(dir) : undefined;
      if (target !== undefined) {
        links += 1;
        dir = p.resolve(parent, target);
        continue;
      }
      if (parent === dir) return abs;
      rest.push(p.basename(dir));
      dir = parent;
    }
  }
}

/**
 * True unless a link takes `abs` out of `root`: `inside` is the check by name, run again on the
 * real paths. A check for another platform's paths (a test's) compares names only.
 */
export function staysInside(
  abs: string,
  root: string,
  platform: string,
  inside: (target: string, root: string) => boolean,
): boolean {
  if (platform !== process.platform) return true;
  return inside(realPath(abs), realPath(root));
}
