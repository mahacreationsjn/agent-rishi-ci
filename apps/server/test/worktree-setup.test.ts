import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Session } from "@agent-rishi/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { restoredSetup } from "../src/services/sessions/setup-gate";
import { type Harness, startHarness } from "./support/harness";

let h: Harness;

beforeAll(async () => {
  const setup = `node -e "require('fs').writeFileSync('setup-ran.txt', 'yes'); console.log('setup output')"`;
  h = await startHarness({}, { ".agent-rishi/project.json": JSON.stringify({ setup: [setup] }) });
});

afterAll(async () => {
  await h?.close();
});

it("runs .agent-rishi/project.json setup commands in a new worktree and records their output", async () => {
  const id = await h.startFakeSession();
  const detail = await h.detail(id);
  const worktree = detail.session.worktreePath;
  expect(worktree).toBeTruthy();
  expect(existsSync(join(worktree as string, "setup-ran.txt"))).toBe(true);
  expect(detail.startMeta?.setup).toEqual([
    expect.objectContaining({
      status: "succeeded",
      output: expect.stringContaining("setup output"),
    }),
  ]);
});

it("never runs it when a team session's worktree is made again", async () => {
  const id = await h.startFakeSession();
  const archived = await h.api("POST", `/sessions/${id}/archive`, { force: true });
  expect(archived.status).toBe(200);
  const { sessionRepo } = h.server.services;
  const team = { permissions: { rights: [], vaultItemIds: [] } } as unknown as Session["team"];
  const session = sessionRepo.update(id, (s) => ({ ...s, team }));
  const worktree = session.worktreePath as string;
  expect(existsSync(worktree)).toBe(false);
  const project = h.server.services.projects.get(session.projectId as string);
  await h.server.runner?.request({
    name: "workspace.prepare",
    sessionId: id,
    repoPath: project.path,
    strategy: "worktree",
    path: worktree,
    branch: session.branch ?? undefined,
    ...restoredSetup(h.server.services.inbox, session, project),
  });
  expect(existsSync(worktree)).toBe(true);
  expect(existsSync(join(worktree, "setup-ran.txt"))).toBe(false);
});
