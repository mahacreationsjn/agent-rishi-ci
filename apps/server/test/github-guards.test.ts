import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { diffPr } from "../src/services/github/diff";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

let env: GithubEnv;
const P = "p-gh";
beforeEach(() => {
  env = createGithubEnv();
});
afterEach(() => env.close());

describe("create_pull_request", () => {
  const open = (session: { id: string }, input = {}) =>
    env.service.createPullRequest(session.id, { title: "Work", ...input });
  const pushes = () => env.runnerCalls.filter((c) => c.name === "git.push");

  it("does nothing while the session plans", async () => {
    const session = env.addSession({ planMode: true });
    await expect(open(session)).rejects.toMatchObject({ code: "planning" });
    expect(env.runnerCalls).toEqual([]);
  });

  it("never pushes the default branch, whatever base it is given", async () => {
    const session = env.addSession({ branch: "main", baseBranch: null });
    await expect(open(session, { base: "elsewhere" })).rejects.toMatchObject({
      code: "same_branch",
    });
    expect(env.runnerCalls).toEqual([]);
  });

  it("says which repository the push is for", async () => {
    await open(env.addSession()).catch(() => undefined);
    expect(pushes()[0]).toMatchObject({ repository: "https://github.com/acme/widgets.git" });
  });
});

it("asks for the token again when it was removed, also in the middle of a lookup", async () => {
  const { auth } = env.service;
  expect((await auth.token())?.value).toBe("tok-1");
  env.ghTokens = ["tok-2"];
  expect((await auth.token())?.value).toBe("tok-1");
  auth.invalidate();
  expect((await auth.token())?.value).toBe("tok-2");
  expect(auth.isCurrent("tok-1")).toBe(false);
});

it("takes over only its own account's issue with a marker", async () => {
  const marker = "<!-- agent-rishi:planning:1 -->";
  env.gh.addIssue({ author: "mallory", body: `copied\n${marker}` });
  expect(await env.service.findIssueByMarker(P, marker)).toBeNull();
  const own = env.gh.addIssue({ author: "octo", body: `the task\n${marker}` });
  expect(await env.service.findIssueByMarker(P, marker)).toMatchObject({ number: own.number });
});

it("tells no news about reviews from before the oldest one known", () => {
  const review = (id: string, submittedAt: string) => ({ id, submittedAt, state: "commented" });
  const checks = { state: "success" };
  const pr = (reviews: object[]) =>
    ({ state: "open", checks, reviews, requestedReviewers: [] }) as never;
  const known = review("b", "2026-11-02T00:00:00Z");
  const events = diffPr(
    pr([known]),
    pr([review("a", "2026-11-01T00:00:00Z"), known, review("c", "2026-11-03T00:00:00Z")]),
    { viewer: null },
  );
  const ids = events
    .filter((e) => e.type === "review.submitted")
    .map((e) => (e.payload as { review: { id: string } }).review.id);
  expect(ids).toEqual(["c"]);
});
