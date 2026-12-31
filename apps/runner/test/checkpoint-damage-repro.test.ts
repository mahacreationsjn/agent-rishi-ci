import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunnerEvent } from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { ProcessSupervisor } from "../src/process/supervisor";
import { prepareWorkspace } from "../src/workspace/worktree";
import { makeRepo, removeDir, sh, tempDir, write } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0).reverse()) removeDir(dir);
});

function clonedBehind() {
  const upstream = makeRepo();
  const clone = tempDir("agent-rishi-clone-");
  const home = tempDir("agent-rishi-home-");
  dirs.push(upstream, clone, home);
  sh(clone, "clone", "-q", upstream, ".");
  sh(clone, "config", "user.name", "Test");
  sh(clone, "config", "user.email", "test@example.com");
  write(upstream, "fresh.txt", "new upstream work\n");
  sh(upstream, "add", "-A");
  sh(upstream, "commit", "-q", "-m", "upstream");
  const events: RunnerEvent[] = [];
  const ctx = {
    home,
    supervisor: new ProcessSupervisor(),
    emit: (event: RunnerEvent) => {
      events.push(event);
    },
  };
  return { upstream, clone, ctx, events };
}

function writeCheckpointRef(repo: string, sessionId: string, index: number, content: string) {
  const refPath = join(repo, ".git", "refs", "agent-rishi", "checkpoints", sessionId, `${index}`);
  mkdirSync(join(refPath, ".."), { recursive: true });
  writeFileSync(refPath, content);
  return refPath;
}

describe("issue #173: damaged checkpoint ref silently stops fetches", () => {
  it("does not silently start a worktree from an old base when an empty checkpoint ref breaks git fetch", async () => {
    const { clone, ctx, events } = clonedBehind();
    writeCheckpointRef(clone, "s1", 11, "");

    const fetchRes = spawnSync("git", ["fetch", "--prune", "--no-recurse-submodules", "origin"], {
      cwd: clone,
      encoding: "utf8",
      windowsHide: true,
    });
    expect(fetchRes.status).not.toBe(0);
    expect(fetchRes.stderr).toContain("fatal: bad object refs/agent-rishi/checkpoints/s1/11");
    expect(fetchRes.stderr).toContain("did not send all necessary objects");

    // A damaged repository must not silently fall back to the stale local branch as if offline.
    let result: { cwd: string } | undefined;
    let error: unknown;
    try {
      result = await prepareWorkspace(
        {
          name: "workspace.prepare",
          sessionId: "sess-after-crash",
          repoPath: clone,
          strategy: "worktree",
          baseRef: "main",
          fetch: true,
          setupCommands: [],
        },
        ctx,
      );
    } catch (err) {
      error = err;
    }

    if (result) {
      expect(
        existsSync(join(result.cwd, "fresh.txt")) || events.length > 0,
        `prepareWorkspace silently started from stale local base (${result.cwd}) with no error or event despite fetch failing with: ${fetchRes.stderr.trim()}`,
      ).toBe(true);
    } else {
      expect(error).toBeDefined();
    }
  });
});
