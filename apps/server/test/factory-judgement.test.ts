import { afterEach, describe, expect, it } from "vitest";
import { factorySetType } from "../src/mcp/tools/factory/index";
import { skipProvider } from "../src/services/factory/provider-failure";
import { isFromUntrusted } from "../src/services/github/issues";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { APPROVE, factorySteps } from "./support/factory-steps";

let env: FactoryEnv;
const { item, tick, later, enable, backlogItem, verifying, review } = factorySteps(() => env);
afterEach(() => env?.close());

describe("follow-ups of work strangers had a part in", () => {
  const FOLLOW_UPS = [{ title: "Tidy the parser" }];

  it("files none by itself, and marks where one a person files comes from", async () => {
    env = createFactoryEnv();
    await enable("dark_factory");
    const { id } = await verifying();
    review(id, { ...APPROVE, followUps: FOLLOW_UPS } as never);
    env.factory.data.updateItem(id, (i) => ({ ...i, trust: "admitted" }));
    const { pr } = item(id);
    env.factory.data.updateItem(id, (i) => ({
      ...i,
      stage: "watching",
      nudges: { ...i.nudges, follow_ups_due: new Date().toISOString() },
      mergeSha: env.gh.main.sha,
      followUps: (i.review?.followUps ?? []).map((f) => ({ ...f, issue: null })),
      pr: pr && { ...pr, state: "merged" },
    }));
    await tick();
    await tick();
    const filed = () => env.gh.issues.filter((i) => i.title === "Tidy the parser");
    expect(filed()).toEqual([]);
    await env.factory.fileFollowUp(env.project.id, id, 0);
    expect(filed()).toHaveLength(1);
    expect(isFromUntrusted(filed()[0]?.body)).toBe(true);
    await tick();
    const taken = env.factory.data
      .items(env.project.id)
      .find((i) => i.issue?.number === filed()[0]?.number);
    expect(taken?.trust).toBe("admitted");
  });
});

it("lets the PM release only holds of its own, on issues of trusted authors", async () => {
  env = createFactoryEnv();
  await enable();
  const issue = (author: string) =>
    env.gh.openIssue({ projectId: env.project.id, title: author, author, labels: [] }).number;
  const [own, byUser, stranger] = [issue("agent-rishi"), issue("agent-rishi"), issue("mallory")];
  await env.factory.hold(env.project.id, { issueNumber: own, reason: "waits" }, "pm");
  await env.factory.hold(env.project.id, { issueNumber: byUser, reason: "waits" }, "user");
  await env.factory.hold(env.project.id, { issueNumber: stranger, reason: "waits" }, "pm");
  const may = (n: number) => env.factory.pmMayRelease(env.project.id, n);
  expect([await may(own), await may(byUser), await may(stranger)]).toEqual([true, false, false]);
});

it("keeps one entry for a question asked again, and no more than twenty open", () => {
  env = createFactoryEnv();
  const session = { projectId: env.project.id, id: "s-decides" } as never;
  const decide = (question: string) =>
    env.factory.recordDecision(session, {
      question,
      decision: "d",
      reasoning: "r",
      needsHuman: true,
    });
  expect(decide("Which colour?").inboxItemId).toBe(decide("which  colour?").inboxItemId);
  for (let n = 0; n < 19; n++) decide(`Question ${n}`);
  expect(() => decide("One more")).toThrow(/20 decisions waiting/);
  expect(() => decide("Which colour?")).not.toThrow();
});

it("believes no usage limit that ends in years", () => {
  const now = new Date("2026-12-25T00:00:00Z");
  const until = Object.values(skipProvider({}, "codex", "2099-01-01T00:00:00Z", now)).map((at) =>
    Date.parse(at),
  );
  expect(Math.max(...until) - now.getTime()).toBeLessThan(9 * 86_400_000);
});

it("asks a reviewer kept through a recovery only about the head it was asked about", async () => {
  env = createFactoryEnv();
  await enable();
  const { id } = await verifying();
  const asked = () => Object.keys(item(id).nudges).filter((k) => k.startsWith("asked_"));
  const [before] = asked();
  expect(before).toBeTruthy();
  env.factory.data.updateItem(id, (i) => ({
    ...i,
    stage: "failed",
    reason: "the runner went away",
    failureKind: "infrastructure",
    finishedAt: new Date().toISOString(),
  }));
  later(60 * 60_000);
  await tick();
  expect(item(id).stage).toBe("verifying");
  expect(asked()).toContain(before);
});

it("starts nothing in a dark factory's scout round once the project left it", async () => {
  env = createFactoryEnv();
  await enable("dark_factory", { tuning: { minBacklog: 5 } });
  await tick();
  const scout = env.factory.data.loop(env.project.id)?.scout;
  expect(scout?.round).toBeTruthy();
  const session = env.repo.get(scout?.sessionId as string);
  await enable("software_factory");
  expect(env.factory.data.loop(env.project.id)?.scout.round).toBeNull();
  expect(env.stopped).toContain(session.id);
  await expect(
    env.factory.fileIssue(session, { title: "x", body: "y" } as never),
  ).rejects.toMatchObject({ status: 409 });
});

it("keeps a feature a feature while a person approves specs, unless they ask for the change", async () => {
  env = createFactoryEnv();
  await enable("software_factory", { tuning: { specApproval: true } });
  const { id } = backlogItem();
  let asked = false;
  const services = {
    factory: env.factory,
    sessionRepo: env.repo,
    orchestration: { loops: { humanLed: () => asked } },
  };
  const setType = () =>
    factorySetType.handler(
      { itemId: id, type: "docs", reason: "only words" } as never,
      {
        services: services as never,
        sessionId: null,
        projectId: env.project.id,
        role: "pm",
        caller: "mcp",
        signal: new AbortController().signal,
      } as never,
    );
  await expect(setType()).rejects.toThrow(/wasn't started by the user's own message/);
  expect(item(id).type).toBe("feature");
  asked = true;
  await setType();
  expect(item(id).type).toBe("docs");
});
