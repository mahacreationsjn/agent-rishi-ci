import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FACTORY_STARTER } from "../src/services/factory/starter";
import { type Harness, startHarness } from "./support/harness";

/**
 * Real-git + real-runner worktree takeover test (#163): verifies the real runner
 * `prepareWorkspace` (`strategy: "existing"` + `takeOverWorktree: true`) and `WorktreeCleanup`
 * behavior (including the mid-switch `isWorktreeHeld` guard reading `FactoryItem.pendingSwitch`).
 */
let h: Harness;

beforeAll(async () => {
  h = await startHarness({
    worktreeCleanup: { initialDelayMs: 60 * 60_000 },
  });
});

afterAll(async () => {
  await h?.close();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

describe("factory builder switch with a real git worktree and real runner (#163)", () => {
  it("keeps uncommitted, untracked, and ignored files, branch, and open PR through mid-switch hold, takeover, and archiving old", async () => {
    const { sessionRepo, sessions, worktreeCleanup, factory } = h.server.services;
    const oldId = await h.startFakeSession();
    const old = sessionRepo.get(oldId);
    const wt = old.worktreePath as string;
    const branch = old.branch as string;
    expect(existsSync(wt)).toBe(true);
    expect(branch).toBeTruthy();

    // Create a tracked edit, an untracked file, a .gitignore'd file, and an open PR.
    writeFileSync(join(wt, ".gitignore"), "ignored.tmp\n");
    writeFileSync(join(wt, "ignored.tmp"), "keep-me-ignored\n");
    writeFileSync(join(wt, "README.md"), "uncommitted tracked change\n");
    writeFileSync(join(wt, "untracked.txt"), "keep-me-untracked\n");
    const pr = {
      number: 170,
      url: "https://github.com/acme/app/pull/170",
      state: "open" as const,
    };
    sessionRepo.update(oldId, (s) => ({ ...s, pr }));

    // 1) Stop old session and wait for its processes to end.
    await sessions.stopKeepingQueue(oldId);
    expect(sessionRepo.get(oldId).status).toBe("stopped");

    // 2) Record an in-progress switch on a real FactoryItem (mid-switch, before new exists).
    const createdItem = factory.data.createItem({
      projectId: old.projectId as string,
      workKey: "issue:163",
      title: "Switch provider at limit",
      summary: "Real worktree takeover check",
      source: "issue",
      stage: "building",
      pr,
      builderSessionId: oldId,
      builderProvider: old.provider,
      pendingSwitch: {
        fromSessionId: oldId,
        fromProvider: old.provider,
        toProvider: "fake",
        toModel: null,
        toModelFree: false,
        worktreePath: wt,
        branch,
        baseBranch: old.baseBranch,
        switchNumber: 1,
        reason: "usage limit reached",
        startedAt: new Date().toISOString(),
        newSessionId: null,
        queued: [],
      },
    });
    expect(factory.data.holdsWorktree(wt)).toBe(true);

    // Mid-switch: even forced archive and sweep must leave the worktree and branch intact.
    const midArchive = await worktreeCleanup.archive(oldId, { force: true });
    expect(midArchive.worktree.status).toBe("failed");
    await worktreeCleanup.sweep();
    expect(existsSync(wt)).toBe(true);
    expect(git(wt, "branch", "--show-current")).toBe(branch);
    expect(readFileSync(join(wt, "README.md"), "utf8")).toBe("uncommitted tracked change\n");
    expect(readFileSync(join(wt, "untracked.txt"), "utf8")).toBe("keep-me-untracked\n");
    expect(readFileSync(join(wt, "ignored.tmp"), "utf8")).toBe("keep-me-ignored\n");

    // 3) Take over existing worktree on a new session via the real runner prepareWorkspace.
    const takeover = sessions.followups.factoryTakeover(oldId, {
      provider: "fake",
      brief: "Continue on the same worktree and PR #170.",
      by: { parentSessionId: null, startedBy: FACTORY_STARTER },
      pr,
    });
    const launch = sessions.launching.get(takeover.sessionId);
    if (launch) await launch;

    // 4) Transfer ownership only after new exists (mirrors completePendingSwitch).
    sessionRepo.update(oldId, (s) => ({ ...s, worktreePath: null }));
    factory.data.updateItem(createdItem.id, (i) => ({
      ...i,
      builderSessionId: takeover.sessionId,
      pendingSwitch: null,
    }));
    expect(factory.data.holdsWorktree(wt)).toBe(false);

    const next = sessionRepo.get(takeover.sessionId);
    expect(next.worktreePath).toBe(wt);
    expect(next.cwd).toBe(wt);
    expect(next.branch).toBe(branch);
    expect(next.pr).toEqual(pr);
    expect(git(wt, "branch", "--show-current")).toBe(branch);
    expect(readFileSync(join(wt, "README.md"), "utf8")).toBe("uncommitted tracked change\n");
    expect(readFileSync(join(wt, "untracked.txt"), "utf8")).toBe("keep-me-untracked\n");
    expect(readFileSync(join(wt, "ignored.tmp"), "utf8")).toBe("keep-me-ignored\n");

    // 5) Archiving old again (forced) and sweeping leaves the worktree, files, branch, and new session intact.
    const postArchive = await worktreeCleanup.archive(oldId, { force: true });
    expect(postArchive.worktree.status).toBe("none");
    await worktreeCleanup.sweep();

    expect(existsSync(wt)).toBe(true);
    expect(git(wt, "branch", "--show-current")).toBe(branch);
    expect(readFileSync(join(wt, "README.md"), "utf8")).toBe("uncommitted tracked change\n");
    expect(readFileSync(join(wt, "untracked.txt"), "utf8")).toBe("keep-me-untracked\n");
    expect(readFileSync(join(wt, "ignored.tmp"), "utf8")).toBe("keep-me-ignored\n");
    expect(sessionRepo.get(takeover.sessionId).status).not.toBe("stopped");
  });
});
