import type { Project } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { mayCarryMemory } from "../src/mcp/tools/pm/issue-trust";

/** Which handoffs may carry what the user had remembered (DESIGN §8.5). */

const project = { id: "p1", kind: "github", factoryLimits: { trustedAuthors: [] } } as never;

/** Issue 1 is the owner's; a stranger opened 2 and commented on 3; GitHub can't be read for 4. */
function services(on = true) {
  return {
    factory: {
      data: {
        item: (id: string) =>
          id === "built"
            ? { id, projectId: "p1", issue: { number: 1, url: "" }, pr: { number: 3, url: "" } }
            : undefined,
      },
      ctx: {
        memory: { work: { on: () => on } },
        store: { item: () => undefined },
        projects: { get: () => project },
        github: {
          isGithubProject: () => true,
          viewerLogin: async () => "owner",
          commenters: async (_id: string, n: number) => {
            if (n === 4) throw new Error("502");
            return [{ login: n === 3 ? "mallory" : "owner", association: "none" }];
          },
        },
      },
    },
    sessionRepo: { find: () => undefined },
    automations: {
      triage: { issueAuthorTrust: async (_p: Project, n: number) => ({ trusted: n !== 2 }) },
    },
  } as never;
}

describe("a handoff carries the memory", () => {
  const may = (workKey?: string, on = true) => mayCarryMemory(services(on), project, { workKey });

  it("on no issue, and on one that only trusted people wrote on", async () => {
    expect(await may()).toBe(true);
    expect(await may("request:csv")).toBe(true);
    expect(await may("issue:1")).toBe(true);
  });

  it("never where a stranger opened the issue or commented, or GitHub can't say", async () => {
    for (const key of ["issue:2", "issue:3", "issue:4", "pr:7"]) expect(await may(key)).toBe(false);
  });

  it("never on factory work whose own pull request a stranger commented on", async () => {
    expect(await mayCarryMemory(services(), project, { factoryItemId: "built" })).toBe(false);
  });

  it("never while agents' work doesn't use it, without asking GitHub", async () => {
    expect(await may("issue:1", false)).toBe(false);
  });
});
