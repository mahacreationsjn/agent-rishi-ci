import { execFileSync } from "node:child_process";
import { homedir, userInfo } from "node:os";
import { isAbsolute, relative } from "node:path";
import { windowsTool } from "@agent-rishi/providers";

/**
 * On Windows a new folder takes over who may read the folder around it. In the user's profile that
 * is the user alone; elsewhere (`D:\\data`) it is usually everybody with an account here, and the data
 * folder holds the install token. So one that is made outside the profile is closed to others.
 */

export function outsideProfile(folder: string, profile = homedir()): boolean {
  const rel = relative(profile, folder);
  return rel === "" || rel.startsWith("..") || isAbsolute(rel);
}

/** The `icacls` arguments that leave a folder to one user, the system and administrators. */
export function closeToOthers(folder: string, user: string): string[] {
  const full = "(OI)(CI)F";
  // The system and the administrators by their fixed ids: their names are translated.
  const allowed = [`${user}:${full}`, `*S-1-5-18:${full}`, `*S-1-5-32-544:${full}`];
  return [folder, "/inheritance:r", "/grant:r", ...allowed, "/q"];
}

/** Close a data folder that was just made. Returns why it couldn't, or null. */
export function makePrivate(folder: string): string | null {
  if (process.platform !== "win32" || !outsideProfile(folder)) return null;
  const { USERDOMAIN } = process.env;
  const { username } = userInfo();
  const user = USERDOMAIN ? `${USERDOMAIN}\\${username}` : username;
  try {
    execFileSync(windowsTool("icacls.exe"), closeToOthers(folder, user), {
      windowsHide: true,
      stdio: "ignore",
      timeout: 15_000,
    });
    return null;
  } catch {
    return `Other users of this computer may be able to read ${folder}: it is outside your profile folder, and its permissions couldn't be changed`;
  }
}
