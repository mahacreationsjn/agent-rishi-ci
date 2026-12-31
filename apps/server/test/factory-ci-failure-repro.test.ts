import { afterEach, describe, expect, it } from "vitest";
import { summarizeChecks } from "../src/services/github/graphql";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

/**
 * Reproduction for issue #166:
 * 1. When CI fails on a factory PR, the revise prompt only says `ci: CI failed: <name>` —
 *    it omits the job, failing tests/error, run URL, and log excerpt.
 * 2. When a check run is cancelled, `summarizeChecks` counts it as a failure and the factory
 *    treats it as author-fixable (starting a revise round instead of re-running CI).
 * 3. `summarizeChecks` trusts `rollup.state === "SUCCESS"` even when a check context is pending.
 */

let env: FactoryEnv;
afterEach(() => env?.close());
const { item, tick, enable, backlogItem } = factorySteps(() => env);

describe("issue #166 reproduction", () => {
  it("names the failing run URL and failing details in the revise prompt", async () => {
    env = createFactoryEnv({ limits: { maxConcurrentSessions: 4 } });
    enable();
    const created = backlogItem("Fix parser edge case", 166);
    await tick();
    const builder = item(created.id).builderSessionId as string;
    const pr = env.gh.openPr({
      sessionId: builder,
      title: "Fix parser edge case",
      files: ["src/parser.ts", "test/parser.test.ts"],
      checks: "failure",
    });
    pr.failedChecks = ["ci/test"];
    pr.failedCheckDetails = [
      {
        check: "ci/test",
        job: "unit-tests",
        url: "https://github.com/acme/app/actions/runs/123/job/456",
        conclusion: "failure",
        failingTests: ["parses empty input"],
        error: "AssertionError: expected null to be ''",
        excerpt: "FAIL test/parser.test.ts\n× parses empty input",
        logError: null,
      },
    ];

    await env.setStatus(builder, "idle");
    await tick();
    await tick();

    const revise = env.messages.find(
      (m) => m.sessionId === builder && /checks for your pull request/.test(m.text),
    );
    expect(revise).toBeDefined();
    const ciLine = revise?.text.split("\n").find((l) => l.startsWith("- ci:"));
    expect(ciLine).toMatch(/https?:\/\/|job|failing test|log/i);
    expect(ciLine).toContain("unit-tests");
    expect(ciLine).toContain("parses empty input");
    expect(ciLine).toContain("https://github.com/acme/app/actions/runs/123/job/456");
  });

  it("does not count a CANCELLED check run as a failure", () => {
    const summary = summarizeChecks({
      state: "FAILURE",
      contexts: {
        nodes: [
          {
            __typename: "CheckRun",
            name: "test",
            status: "COMPLETED",
            conclusion: "CANCELLED",
            detailsUrl: "https://github.com/acme/app/actions/runs/123/job/456",
          },
        ],
      },
    });
    // Fails today: CANCELLED is in FAILED, so summary.failed === 1 and summary.state === "failure".
    expect(summary.failed).toBe(0);
    expect(summary.state).not.toBe("failure");
  });

  it("does not report success when a check context on the head commit is still pending", () => {
    const summary = summarizeChecks({
      state: "SUCCESS",
      contexts: {
        nodes: [
          {
            __typename: "CheckRun",
            name: "build",
            status: "COMPLETED",
            conclusion: "SUCCESS",
            detailsUrl: "https://github.com/acme/app/actions/runs/123/job/1",
          },
          {
            __typename: "StatusContext",
            context: "external-ci/integration",
            state: "PENDING",
            targetUrl: "https://github.com/acme/ci/actions/runs/999",
          },
        ],
      },
    });
    // Fails today: rollupState returns "success" whenever rollup.state === "SUCCESS".
    expect(summary.state).toBe("pending");
  });
});
