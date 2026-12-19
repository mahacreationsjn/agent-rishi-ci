import { describe, expect, it } from "vitest";
import { GithubFactoryPort } from "../src/services/factory/github-port";
import { EVIDENCE_HEADING } from "../src/services/github/evidence";
import type { GithubService } from "../src/services/github/github-service";

/**
 * Only Agent Rishi's own evidence comments count toward a PR's evidence, since anyone can comment
 * on a public repository. When the account it uses can't be read, no comment counts.
 */
function port(viewer: string | null, author: string) {
  const body = `${EVIDENCE_HEADING}\n\n![s](https://github.com/o/r/blob/x/s.png?raw=true)\n\n<details><summary>Test output</summary>ok</details>`;
  const github = {
    githubRepo: () => ({ owner: "o", repo: "r" }),
    connection: async () => {
      if (!viewer) throw new Error("offline");
      return { login: viewer };
    },
    client: {
      run: async (fn: (o: unknown) => unknown) =>
        fn({ paginate: async () => [{ body, user: { login: author } }], rest: { issues: {} } }),
    },
  } as unknown as GithubService;
  return new GithubFactoryPort(github);
}

describe("factory evidence", () => {
  it("counts only the account's own evidence comments", async () => {
    expect(await port("rishi-bot", "rishi-bot").evidence("p", 7, null)).toEqual({
      screenshots: true,
      testOutput: true,
    });
    expect(await port("rishi-bot", "mallory").evidence("p", 7, null)).toEqual({
      screenshots: false,
      testOutput: false,
    });
  });

  it("counts no comment when the account can't be read", async () => {
    expect(await port(null, "mallory").evidence("p", 7, null)).toEqual({
      screenshots: false,
      testOutput: false,
    });
  });
});
