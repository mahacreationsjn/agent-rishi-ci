/**
 * Windows device paths (§11.2): `\\?\C:\x`, `\\.\C:\x`, `//?/C:/x` and the NT form `\??\C:\x` open
 * the file `C:\x`, and `\\?\UNC\server\share\x` the share `\\server\share\x`. Read as written, they
 * look like a UNC path on a server named `?` or `.`, so Agent Rishi's home and the worktree would not be
 * recognised in them. Other device paths (`\\?\Volume{…}\x`, `\\.\pipe\x`) stay as they are.
 */
const DEVICE = /^(?:[\\/]{2}[?.]|\\\?\?)[\\/](?:([a-z]:(?:[\\/]|$))|unc[\\/])/i;

/**
 * True for a device path that opens files in a way that doesn't say which: a volume by its number,
 * or `GLOBALROOT`. Not a pipe or the null device.
 */
export const hidesDrive = (value: string): boolean => {
  const path = value.trim().replace(/^["']|["']$/g, "");
  return (
    /^(?:[\\/]{2}[?.]|\\\?\?)[\\/]/.test(path) &&
    !DEVICE.test(path) &&
    !/^.{4}(?:pipe[\\/]|nul$)/i.test(path)
  );
};

/** `value` (a Windows path) with a device prefix before a drive or `UNC` taken off. */
export function fromDevicePath(value: string): string {
  const match = DEVICE.exec(value);
  if (!match) return value;
  const rest = value.slice(match[0].length);
  return match[1] ? match[1] + rest : `\\\\${rest}`;
}
