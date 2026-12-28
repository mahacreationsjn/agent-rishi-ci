/** Other ways to write a path (§11.2): a `file:` URL, Git Bash's, and what Windows makes of a name. */

/** The file a `file:` URL names (`curl file:///x`), as a path; anything else unchanged. */
export function fromFileUrl(value: string, win: boolean): string {
  const url = /^file:(?:\/\/(?:localhost)?(?=\/))?(?!\/\/)(.+)$/i.exec(value);
  if (!url?.[1]) return value;
  let file = url[1].replace(/[?#].*$/, "");
  try {
    file = decodeURIComponent(file);
  } catch {
    // Not encoded: as written.
  }
  return win ? file.replace(/^\/+(?=[a-z]:)/i, "") : file;
}

/**
 * A Windows path as Windows opens it: a name's trailing dots and spaces are dropped, and what
 * follows its `:` is a stream of the same file (`cli.json::$DATA`).
 */
export function windowsName(abs: string): string {
  return abs
    .split("\\")
    .map((part, i) => {
      if (i === 0 || /^\.*$/.test(part)) return part;
      return part.replace(/:.*$/s, "").replace(/[. ]+$/, "");
    })
    .join("\\");
}

/**
 * Git Bash paths on Windows: `/c/Users/x` is `C:\Users\x`, and `/tmp` is the user's temp
 * directory. WSL's mounts of the same drives (`/mnt/c/Users/x`, as `wsl` hands a Linux command
 * its paths) are read the same way.
 */
export function fromGitBash(value: string, temp: string | undefined, shell?: string): string {
  // PowerShell reads `/tmp/x` as `\tmp\x` on the current drive.
  if (temp && shell !== "powershell" && /^\/tmp(?=$|\/)/.test(value)) return temp + value.slice(4);
  const drive = /^(?:\/mnt)?\/([a-z])(?=$|\/)/i.exec(value);
  if (drive?.[1]) return `${drive[1].toUpperCase()}:\\${value.slice(drive[0].length + 1)}`;
  return value;
}

/**
 * A POSIX shell's `$$` is its process number, so a name that ends in it (`/tmp/check-$$`) is one
 * folder, whichever number it gets. PowerShell's `$$` is a word of the line before: left as it is.
 */
export function withoutPid(value: string, shell?: string): string {
  return shell === "posix" ? value.replace(/(?<=[\w-])\$\$(?=$|[\\/"'])/g, "0") : value;
}
