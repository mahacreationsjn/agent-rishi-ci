import { afterEach, expect, it } from "vitest";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

/** The issue closes with the merge, also when the agent rewrote its pull request's description. */

let env: FactoryEnv;
const s = factorySteps(() => env);
afterEach(async () => {
  await env?.close();
});

it("puts a lost `Fixes #n` back on the pull request, once", async () => {
  env = createFactoryEnv();
  await s.enable();
  const { id } = s.backlogItem("Add a counter", 3);
  await s.tick();
  const builder = s.item(id).builderSessionId as string;
  const pr = env.gh.openPr({
    sessionId: builder,
    title: "Add a counter",
    files: ["src/a.ts", "src/a.test.ts"],
    body: "Counts things. See #3.",
  });
  await env.setStatus(builder, "idle");
  await s.tick();
  await s.tick();
  expect(pr.body).toBe("Counts things. See #3.\n\nFixes #3");
});
