import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentMemory,
  LESSON_BRIEF_DELAY_MS,
  MEMORY_DEFAULT_MAX_TOKENS,
  OWNER_MEMORY_SCOPE,
} from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { estimateTokens } from "../src/services/memory/brief-block";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

/** The memory in builders' and reviewers' briefs, and what builders learn (DESIGN §8.5). */

let env: FactoryEnv;
afterEach(() => env?.close());
const { item, tick, backlogItem, verifying, review, enable } = factorySteps(() => env);

async function start(on = true, autoMerge = false) {
  env = createFactoryEnv({ limits: { maxConcurrentSessions: 4 } });
  env.settings.update({ memory: { inAgentWork: on } });
  await enable("software_factory", { autoMerge });
}
const brief = (workKey: string) =>
  env.starts.filter((s) => s.workKey === workKey).at(-1)?.input?.text ?? "";
const reviewBrief = (id: string) => brief(`factory:review:${item(id).pr?.number}`);
const notes = (text: string) =>
  writeFileSync(join(env.project.path, ".agent-rishi", "notes.md"), text);
const block = (text: string) =>
  /<agent_rishi_memory>[\s\S]*<\/agent_rishi_memory>/.exec(text)?.[0] ?? "";

/** What the builder of `id` says it learned, through `finish`. */
const learn = (id: string, ...texts: string[]) =>
  env.memory.work.learn(env.repo.get(item(id).builderSessionId as string), item(id), texts);
const learned = () =>
  env.memory.list(env.project.id).filter((m) => m.sourceTaskId.startsWith("factory:"));
const aDayLater = () => {
  env.clock.offsetMs += LESSON_BRIEF_DELAY_MS + 1;
};
const forBrief = (role: "builder" | "reviewer", text: string) =>
  env.memory.work.forBrief({ projectId: env.project.id, role, text, now: env.now() });

describe("briefs", () => {
  it("carry what the user said for the project, and what else is about the work", async () => {
    await start();
    env.memory.remember(env.project.id, "Prices are always in rupees");
    env.memory.remember(OWNER_MEMORY_SCOPE, "A counter starts at one, never at zero");
    env.memory.remember(OWNER_MEMORY_SCOPE, "Answer me in Telugu");
    notes("- The counter keeps its state in the URL\n- Deploys run from the laptop\n");
    const { id } = await verifying();
    for (const text of [brief("issue:3"), reviewBrief(id)]) {
      expect(block(text)).toContain("Prices are always in rupees");
      expect(block(text)).toContain("A counter starts at one");
      expect(block(text)).toContain("keeps its state in the URL");
      expect(block(text)).not.toContain("Telugu");
      expect(block(text)).not.toContain("laptop");
      expect(block(text)).toMatch(/never override/);
    }
  });

  it("carry none of it while it is off, as it is until the user turns it on", async () => {
    await start(false);
    expect(env.settings.get().memory.inAgentWork).toBe(false);
    env.memory.remember(env.project.id, "Prices are always in rupees");
    const { id } = await verifying();
    expect(brief("issue:3")).not.toMatch(/rupees|`learned`/);
    expect(reviewBrief(id)).not.toContain("rupees");
    // The memory's main switch turns it off here too.
    env.settings.update({ memory: { inAgentWork: true, inConversations: false } });
    expect(env.memory.work.on()).toBe(false);
    expect(learn(id, "The suite needs port 4000 free")).toBe(0);
  });

  it("carry none of it where a stranger could make an agent repeat it", async () => {
    await start();
    env.memory.remember(env.project.id, "The client is called Lotus");
    const created = backlogItem();
    env.factory.data.updateItem(created.id, (i) => ({ ...i, trust: "admitted" }));
    await tick();
    expect(brief("issue:3")).not.toMatch(/Lotus|`learned`/);

    // Nor when GitHub can't say who commented.
    env.gh.commentsReadable = false;
    backlogItem("Add a timer", 4);
    await tick();
    expect(brief("issue:4")).not.toBe("");
    expect(brief("issue:4")).not.toMatch(/Lotus|`learned`/);
  });

  it("stay within the limit, and what the user said comes before the notes", async () => {
    await start();
    for (let n = 0; n < 30; n++)
      env.memory.remember(
        env.project.id,
        `Rule ${n} of the house, ${"with many words ".repeat(5)}`,
      );
    env.memory.remember(
      env.project.id,
      `A counter never goes below zero, ${"whatever it counts ".repeat(5)}`,
    );
    notes("- The counter keeps its state in the URL\n");
    const text = forBrief("builder", "Add a counter");
    expect(estimateTokens(text)).toBeLessThanOrEqual(MEMORY_DEFAULT_MAX_TOKENS);
    // Over the limit, what is about the work goes first.
    expect(text).toContain("never goes below zero");
  });

  it("never cost the work its brief when the memory fails", async () => {
    await start();
    env.memory.remember(env.project.id, "Prices are always in rupees");
    env.db.client.exec("DROP TABLE agent_memories");
    await verifying();
    expect(brief("issue:3")).toContain("Add a counter");
    expect(block(brief("issue:3"))).toBe("");
  });
});

describe("what builders learn", () => {
  const PORT = "The counter suite needs port 4000 free";

  it("waits for the user's yes, then reaches everyone", async () => {
    await start();
    const { id } = await verifying();
    expect(brief("issue:3")).toContain("`learned`");
    expect(reviewBrief(id)).not.toContain("`learned`");
    expect(learn(id, PORT)).toBe(1);
    const [entry] = learned() as [AgentMemory];
    expect(entry).toMatchObject({ content: PORT, verificationStatus: "unverified" });
    // On the user's page for all projects too, so they find it.
    expect(env.memory.list().map((m) => m.id)).toEqual([entry.id]);
    aDayLater();
    expect(forBrief("builder", "the counter")).toBe("");
    expect(env.memory.recall([env.project.id])).toEqual([]);

    env.memory.approve(entry.id);
    expect(forBrief("builder", "the counter")).toContain(PORT);
    expect(forBrief("reviewer", "the counter")).toContain(PORT);
    expect(env.memory.recall([env.project.id]).map((m) => m.content)).toEqual([PORT]);
    expect(env.memory.list()).toEqual([]);
    expect(() => env.memory.approve(entry.id)).toThrow(/waiting/);
  });

  it("is used at once after the user's yes, however new it is", async () => {
    await start();
    const { id } = await verifying();
    learn(id, PORT);
    env.memory.approve((learned()[0] as AgentMemory).id);
    expect(forBrief("builder", "the counter")).toContain(PORT);
  });

  it("is never suggested again once dismissed, and nothing twice", async () => {
    await start();
    const { id } = await verifying();
    expect(learn(id, PORT, PORT.toUpperCase())).toBe(1);
    expect(learn(id, PORT)).toBe(0);
    env.memory.forget((learned()[0] as AgentMemory).id);
    expect(learned()).toEqual([]);
    expect(learn(id, PORT)).toBe(0);
    expect(learned()).toEqual([]);
  });

  it("never holds a secret, and a suggestion too many is left out", async () => {
    await start();
    const { id } = await verifying();
    const key = `sk-ant-api03-${"a1B2".repeat(12)}`;
    learn(id, `The key is ${key}`);
    expect(JSON.stringify(learned())).not.toContain(key);
    for (let n = 0; n < 40; n++) learn(id, `Fact number ${n} about the build`);
    expect(learned().length).toBeLessThanOrEqual(30);
  });

  it("comes from builders of trusted work only", async () => {
    await start();
    const { id } = await verifying();
    const reviewer = env.repo.get(item(id).reviewerSessionId as string);
    expect(env.memory.work.learn(reviewer, item(id), [PORT])).toBe(0);
    env.factory.data.updateItem(id, (i) => ({ ...i, trust: "admitted" }));
    expect(learn(id, PORT)).toBe(0);
  });

  const merged = async (before: (id: string) => void = () => {}) => {
    await start(true, true);
    const { id } = await verifying();
    learn(id, PORT);
    before(id);
    await review(id);
    await tick();
    await tick();
    expect(item(id).stage).toBe("merged");
  };

  it("is kept for later builders, a day later, once CI passed on the merge", async () => {
    await merged();
    expect(learned()[0]).toMatchObject({
      verificationStatus: "verified",
      verificationEvidence: "ci_green",
    });
    expect(forBrief("builder", "the counter")).toBe("");
    expect(env.memory.recall([env.project.id])).toEqual([]);
    aDayLater();
    expect(forBrief("builder", "the counter")).toContain(PORT);
    // Reviewers judge for themselves: what builders say isn't theirs to take on trust.
    expect(forBrief("reviewer", "the counter")).toBe("");
  });

  it("keeps waiting for the user when GitHub can't say who commented", async () => {
    await merged(() => {
      env.gh.commentsReadable = false;
    });
    expect(learned()[0]).toMatchObject({ verificationStatus: "unverified" });
  });
});
