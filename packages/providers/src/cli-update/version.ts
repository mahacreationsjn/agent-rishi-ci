import { compareVersions as compareSemver } from "@agent-rishi/contracts";

/** Strict exact version string accepted by npm pinning (no ranges, flags, or shell chars). */
const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** Cursor dated build: `YYYY.MM.DD-<build>` (for example `2026.10.22-1a2b3c4`). */
const DATED_BUILD_RE = /^(20\d{2})\.(\d{1,2})\.(\d{1,2})(?:[-.]([\w.-]+))?$/;

export function isExactSemver(version: string): boolean {
  return EXACT_SEMVER_RE.test(version);
}

/**
 * Compare two CLI versions. Handles standard semver (including prereleases) and Cursor's dated
 * builds (`2026.10.22-1a2b3c4`). For two dated builds with the same date and different commit
 * hashes, returns 0 (cannot determine order from hashes alone).
 */
export function compareCliVersions(a: string, b: string): number {
  const ta = a.trim().replace(/^v/, "");
  const tb = b.trim().replace(/^v/, "");
  if (ta === tb) return 0;

  const da = DATED_BUILD_RE.exec(ta);
  const db = DATED_BUILD_RE.exec(tb);
  if (da && db) {
    for (let i = 1; i <= 3; i++) {
      const diff = Number(da[i]) - Number(db[i]);
      if (diff !== 0) return diff;
    }
    return 0;
  }

  return compareSemver(ta, tb);
}

/** True when `candidate` is strictly newer than `current`. */
export function isNewerCliVersion(candidate: string | null, current: string | null): boolean {
  if (!candidate || !current) return false;
  return compareCliVersions(candidate, current) > 0;
}
