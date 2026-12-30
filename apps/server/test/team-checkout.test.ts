import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Session, TeamRun } from "@agent-rishi/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { isTeamCheckout } from "../src/services/sessions/launcher-helpers";
import { type Harness, startHarness, waitUntil } from "./support/harness";

const HOUR = 60 * 60 * 1000;
const role = {
  kind: "role_template",
  version: 1,
  id: "reader",
  name: "Reader",
  instructions: "Read",
  model: { capability: "code-agent" },
  rights: ["read-repository"],
  report: [{ name: "notes", type: "string" }],
};
const team = (id: string, over: object = {}) => ({
  kind: "team",
  version: 1,
  id,
  name: id,
  steps: [{ kind: "role", id: "read", role: "reader" }],
  ...over,
});

let clock = 0;
let h: Harness;
/** What each role's checkout held when its session got it. */
const seen: { path: string; readme: string; head: string }[] = [];
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();

beforeAll(async () => {
  h = await startHarness(
    { worktreeCleanup: { now: () => new Date(Date.now() + clock), initialDelayMs: 24 * HOUR } },
    {
      ".agent-rishi/teams/reader.yaml": stringify(role),
      ".agent-rishi/teams/pinned.yaml": stringify(team("pinned", { code: "commit" })),
      ".agent-rishi/teams/plain.yaml": stringify(team("plain")),
    },
  );
  h.server.services.store.subscribe((events) => {
    for (const { type, payload } of events) {
      const session = (payload as { session?: Session }).session;
      const path = session?.worktreePath;
      if (type !== "session.updated" || !session || !path || session.worktreeRemovedAt) continue;
      if (seen.some((one) => one.path === path) || !existsSync(join(path, "README.md"))) continue;
      const readme = readFileSync(join(path, "README.md"), "utf8").replaceAll("\r\n", "\n");
      seen.push({ path, readme, head: git(path, "rev-parse", "HEAD") });
      // What a role's tools leave behind: it doesn't keep the checkout from going.
      writeFileSync(join(path, "left-behind.txt"), "x");
    }
  });
});
afterAll(() => h?.close());

const sessionsOf = (runId: string) =>
  h.server.services.sessionRepo
    .list({ projectId: h.projectId })
    .filter((session) => session.team?.runId === runId);
/** The Fake never answers with a report, so its role is asked three times, then the run waits. */
async function run(teamId: string): Promise<TeamRun> {
  const res = await h.api("POST", `/projects/${h.projectId}/teams/${teamId}/runs`, {
    goal: "Look",
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const { id } = TeamRun.parse(res.body);
  return waitUntil(() => {
    const now = h.server.services.teams.get(id);
    return now.status === "queued" ? now : undefined;
  });
}

describe("a role's checkout of its run's commit", () => {
  let pinned: TeamRun;
  let commit: string;

  it("holds that commit, and goes after the role's step with what was left in it", async () => {
    commit = git(h.repo, "rev-parse", "HEAD");
    writeFileSync(join(h.repo, "README.md"), "# not committed\n");
    pinned = await run("pinned");
    expect(pinned).toMatchObject({ code: { commit, uncommitted: 1 }, reason: "invalid_report" });
    expect(seen.map(({ readme, head }) => ({ readme, head }))).toEqual(
      Array.from({ length: 3 }, () => ({ readme: "# test\n", head: commit })),
    );
    const sessions = sessionsOf(pinned.id);
    expect(new Set(sessions.map(({ worktreePath }) => worktreePath)).size).toBe(3);
    await waitUntil(() => sessionsOf(pinned.id).every((s) => s.worktreeRemovedAt));
    expect(seen.filter(({ path }) => existsSync(path))).toEqual([]);
    // Nothing of it stays in the project: no branch, no worktree, and its own changes as they were.
    expect(git(h.repo, "worktree", "list").split("\n")).toHaveLength(1);
    expect(git(h.repo, "branch", "--format=%(refname:short)")).toBe("main");
    expect(readFileSync(join(h.repo, "README.md"), "utf8")).toBe("# not committed\n");
  });

  it("comes back at the same commit when the owner writes to the role, and is theirs then", async () => {
    git(h.repo, "commit", "-q", "-a", "-m", "two");
    seen.length = 0;
    const { id } = sessionsOf(pinned.id)[0] as Session;
    const sent = await h.api("POST", `/sessions/${id}/messages`, { input: { text: "more" } });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const back = await waitUntil(async () => {
      const { session } = await h.detail(id);
      return !session.worktreeRemovedAt && session.status === "idle" ? session : undefined;
    });
    expect(seen).toMatchObject([{ readme: "# test\n", head: commit }]);

    expect(isTeamCheckout(back)).toBe(true);
    // What is there now may be the owner's work: only the usual rules for worktrees remove it.
    const { worktreeCleanup } = h.server.services;
    await worktreeCleanup.removeTeamCheckout(id);
    clock = 2 * HOUR;
    expect(await worktreeCleanup.sweep()).toEqual([]);
    expect(existsSync(join(back.worktreePath as string, "left-behind.txt"))).toBe(true);
    clock = 0;
  });

  it("goes with the next hourly cleanup when it couldn't be removed after the step", async () => {
    const { worktreeCleanup } = h.server.services;
    const failed = vi.spyOn(worktreeCleanup, "removeTeamCheckout").mockResolvedValue();
    const { id } = await run("pinned");
    await waitUntil(() => failed.mock.calls.length === 3);
    failed.mockRestore();
    const left = sessionsOf(id).map((session) => session.id);
    const there = () => sessionsOf(id).filter((s) => existsSync(s.worktreePath as string)).length;
    expect(there()).toBe(3);
    expect(await worktreeCleanup.sweep()).toEqual([]);
    clock = 2 * HOUR;
    expect((await worktreeCleanup.sweep()).sort()).toEqual(left.sort());
    expect(there()).toBe(0);
    clock = 0;
  });

  it("isn't made for a team that reads the project folder", async () => {
    seen.length = 0;
    const plain = await run("plain");
    expect(plain.code).toBeUndefined();
    const sessions = sessionsOf(plain.id);
    expect(sessions.map(({ cwd, worktreePath }) => [cwd, worktreePath])).toEqual(
      sessions.map(() => [h.server.services.projects.get(h.projectId).path, null]),
    );
    expect(sessions).toHaveLength(3);
    expect(seen).toEqual([]);
    expect(sessions.some(isTeamCheckout)).toBe(false);
  });
});
