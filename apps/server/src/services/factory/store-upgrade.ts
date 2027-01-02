import {
  type FactoryItem,
  type FactoryLoop,
  FactoryTuning,
  LEGACY_SIZE_LIMITS,
  ScoutState,
} from "@agent-rishi/contracts";

/** Items and loops saved by older versions, brought up to date as they are read. */

/** Fields items saved before 0.6 lack (the projection keeps the JSON as it was written). */
export const ITEM_DEFAULTS = {
  earlierPrs: [],
  type: null,
  classification: null,
  author: null,
  admittedBy: null,
  investigation: null,
  specApproval: null,
  nudges: {},
  pendingSwitch: null,
  pendingReviewerSwitch: null,
  ciFlakyFailures: {},
  ciRevise: null,
  unrelatedCiReruns: {},
  seenCommenters: [],
  largeChange: null,
  sessionsArchivedAt: null,
  earlierSessionIds: [],
  sessionIds: [],
  itemBudgetSince: null,
  failureKind: null,
  rebuiltFrom: null,
  stepSince: null,
  mergePath: null,
  followUps: [],
  spotCheck: null,
  lessonsNote: null,
  stop: null,
  issueChangedAt: null,
  decisions: [],
} satisfies Partial<FactoryItem>;

/** Trust wasn't recorded once: nobody knows then who opened the issue, so a person merges it. */
export const unknownTrust = (item: FactoryItem): FactoryItem["trust"] =>
  item.source === "issue" ? "admitted" : "trusted";

/** An item as read from the projection, with the fields newer versions added. */
export function withItemDefaults(item: FactoryItem): FactoryItem {
  return { ...ITEM_DEFAULTS, ...item, trust: item.trust ?? unknownTrust(item) };
}

export const TUNING_DEFAULTS = FactoryTuning.parse({});

/** A loop as read from the projection: newer tuning knobs and the scout filled in. */
export function upgradeLoop(loop: FactoryLoop): FactoryLoop {
  return upgradeSizeLimits({
    ...loop,
    discovery: loop.discovery ?? [],
    fastMergeHold: loop.fastMergeHold ?? null,
    scout: ScoutState.parse(loop.scout ?? {}),
    tuning: { ...TUNING_DEFAULTS, ...loop.tuning },
    // Loops saved before drains existed have none.
    drain: loop.drain ? { ...loop.drain, deadline: loop.drain.deadline ?? null } : null,
    // Loops saved before the sweep of failed sessions (#411) haven't run it.
    failedSessionsSweptAt: loop.failedSessionsSweptAt ?? null,
    // Loops saved before holds (#593) have none.
    holds: loop.holds ?? [],
  });
}

/**
 * Loops saved before 0.4.4 carry the old default size limits (800 lines, 40 files, counting
 * lockfiles and generated files), which blocked ordinary scaffolds. Untouched old defaults
 * become the current defaults; limits someone chose are kept.
 */
export function upgradeSizeLimits(loop: FactoryLoop): FactoryLoop {
  const t = loop.tuning;
  if (
    t.maxChangedLines !== LEGACY_SIZE_LIMITS.maxChangedLines ||
    t.maxChangedFiles !== LEGACY_SIZE_LIMITS.maxChangedFiles
  ) {
    return loop;
  }
  const defaults = FactoryTuning.parse({});
  return {
    ...loop,
    tuning: {
      ...t,
      maxChangedLines: defaults.maxChangedLines,
      maxChangedFiles: defaults.maxChangedFiles,
    },
  };
}
