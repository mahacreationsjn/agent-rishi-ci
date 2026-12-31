import {
  Checkpoint,
  DiffResult,
  EventEnvelope,
  RepoHealthReport,
  RunnerCommand,
  RunnerCommandResults,
} from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";

describe("repo-health and lost-checkpoint contracts", () => {
  it("round-trips git.checkHealth command and RepoHealthReport result", () => {
    const cmd = {
      name: "git.checkHealth" as const,
      repoPath: "/tmp/repo",
      repair: true,
      quarantineDir: "/tmp/home/quarantine/git-refs",
      fetchAfterRepair: true,
      worktreePaths: ["/tmp/home/wt/proj/s1"],
    };
    expect(RunnerCommand.parse(cmd)).toEqual(cmd);

    const report = {
      repoPath: "/tmp/repo",
      ok: false,
      checkedRefs: 5,
      checkedWorktrees: 2,
      damagedOwnRefs: [
        {
          ref: "refs/agent-rishi/checkpoints/s1/11",
          reason: "empty" as const,
          detail: "ref file is 0 bytes",
          movedTo: "/tmp/home/quarantine/git-refs/abc/t1/refs/agent-rishi/checkpoints/s1/11",
        },
      ],
      damagedUserItems: [
        {
          kind: "branch" as const,
          name: "refs/heads/main",
          reason: "empty" as const,
          detail: "ref file is 0 bytes",
          inspectCommand: "git show-ref --verify refs/heads/main; git fsck --full",
        },
      ],
      damagedWorktrees: [
        {
          path: "/tmp/home/wt/proj/s1",
          emptyFiles: ["HEAD"],
          managed: true,
        },
      ],
      fetchAfterRepair: "ok" as const,
      fetchError: null,
      durationMs: 12.5,
    };
    expect(RepoHealthReport.parse(report)).toEqual(report);
    expect(RunnerCommandResults["git.checkHealth"].parse(report)).toEqual(report);
  });

  it("round-trips workspace.prepare fetchStatus and fetchNote", () => {
    const res = {
      cwd: "/tmp/wt",
      branch: "agent-rishi/abc",
      created: true,
      fetchStatus: "offline" as const,
      fetchNote: "Could not reach origin; started from local branch",
    };
    expect(RunnerCommandResults["workspace.prepare"].parse(res)).toEqual(res);
  });

  it("round-trips checkpoint.lost event, Checkpoint lost fields, and DiffResult lostReason", () => {
    const event = {
      seq: 1,
      ts: "2027-01-01T00:00:00.000Z",
      type: "checkpoint.lost" as const,
      sessionId: "s1",
      payload: {
        sessionId: "s1",
        ref: "refs/agent-rishi/checkpoints/s1/2",
        index: 2,
        reason: "empty: ref file is 0 bytes",
        movedTo: "/tmp/quarantine/2",
        at: "2027-01-01T00:00:00.000Z",
      },
    };
    expect(EventEnvelope.parse(event)).toEqual(event);

    const cp = {
      sessionId: "s1",
      index: 2,
      ref: "refs/agent-rishi/checkpoints/s1/2",
      commit: "abc123",
      turnId: "t2",
      createdAt: "2027-01-01T00:00:00.000Z",
      lostAt: "2027-01-01T00:01:00.000Z",
      lostReason: "empty: ref file is 0 bytes",
    };
    expect(Checkpoint.parse(cp)).toEqual(cp);

    const diff = {
      scope: { kind: "turn" as const, turnId: "t2" },
      files: [],
      turns: [
        {
          id: "t2",
          index: 2,
          label: "Turn 2 (lost)",
          at: "2027-01-01T00:00:00.000Z",
          lost: true,
        },
      ],
      lostReason: "empty: ref file is 0 bytes",
    };
    expect(DiffResult.parse(diff)).toEqual(diff);
  });
});
