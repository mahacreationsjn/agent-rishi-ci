import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GithubFactoryPort } from "../src/services/factory/github-port";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

let env: GithubEnv;
const P = "p-gh";
const BRANCH = "agent-rishi/task-1";

beforeEach(() => {
  env = createGithubEnv();
});
afterEach(() => env.close());

const pr = (number: number) => env.service.data.pr(P, number);

describe("a PR from a fork whose branch has a session's branch name", () => {
  it("isn't the session's, and the factory doesn't take it for its own", async () => {
    const { id: session } = env.addSession({ branch: BRANCH, startedBy: { kind: "pm" } });
    const factory = new GithubFactoryPort(env.service);
    env.gh.addPr("feature/human");
    await env.service.syncNow(P);

    const own = env.gh.addPr(BRANCH);
    await env.service.syncNow(P);
    expect(factory.prForSession(P, session, BRANCH)?.number).toBe(own.number);

    // Newer, so it comes first in every list.
    const fork = env.gh.addPr(BRANCH, {}, { fromFork: true });
    await env.service.syncNow(P);
    expect(pr(own.number)).toMatchObject({ fromFork: false, sessionId: session });
    expect(pr(fork.number)).toMatchObject({ fromFork: true, sessionId: null });
    expect(factory.prForSession(P, session, BRANCH)?.number).toBe(own.number);
    expect(env.service.sync.hasUnlinkedPr(P, BRANCH)).toBe(false);
  });

  it("is taken off the session an older version gave it to by that name", async () => {
    const { id: session } = env.addSession({ branch: BRANCH, startedBy: { kind: "pm" } });
    const fork = env.gh.addPr(BRANCH, {}, { fromFork: true });
    await env.service.syncNow(P);
    const row = pr(fork.number);
    if (!row) throw new Error("not synced");
    // As it was before forks were tracked: linked, and nothing said about the fork.
    const { fromFork: _, ...old } = { ...row, sessionId: session };
    env.store.append([
      { type: "pr.updated", sessionId: session, payload: { pr: old, changes: ["sessionId"] } },
    ]);
    const ref = { number: row.number, url: row.url, state: row.state, title: row.title };
    env.repo.update(session, (s) => ({ ...s, pr: ref }));
    expect(pr(fork.number)?.fromFork).toBeUndefined();

    await env.service.syncNow(P);
    expect(pr(fork.number)).toMatchObject({ fromFork: true, sessionId: null });
    expect(env.repo.get(session).pr).toBeNull();
    const factory = new GithubFactoryPort(env.service);
    await expect(factory.prDetails(P, fork.number)).rejects.toThrow(/comes from a fork/);
  });

  it("isn't the session's when it is the only one, also in the first import", async () => {
    const { id: session } = env.addSession({ branch: BRANCH, startedBy: { kind: "pm" } });
    const fork = env.gh.addPr(BRANCH, {}, { fromFork: true });
    await env.service.syncNow(P);
    expect(pr(fork.number)?.sessionId).toBeNull();
    expect(new GithubFactoryPort(env.service).prForSession(P, session, BRANCH)).toBeNull();
  });
});
