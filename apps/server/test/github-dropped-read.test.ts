import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { errorResponse } from "../src/routes/validate";
import { conflict, ServiceError } from "../src/services/errors";
import { GithubClient } from "../src/services/github/client";

/**
 * One dropped connection, or one 502 from GitHub, doesn't fail a page: a read is asked again once.
 * A write never is, since GitHub may have done it. What still fails upstream is in the server's log.
 */

const DROPPED = () => {
  throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
};
const status = (code: number, headers?: Record<string, string>) => () =>
  Response.json({ message: `HTTP ${code}` }, { status: code, ...(headers ? { headers } : {}) });
const ok = () => Response.json({ data: { viewer: { login: "me" } }, title: "A change" });

/** A client whose GitHub gives these answers in turn, and how often it was asked. */
function github(...answers: Array<() => Response>) {
  const asked: string[] = [];
  const client = new GithubClient({
    auth: { token: async () => ({ value: "t" }), lastReason: () => null, invalidate: () => {} },
    fetch: async (input: unknown, init?: RequestInit) => {
      asked.push(`${init?.method} ${new URL(String(input)).pathname}`);
      return (answers[asked.length - 1] ?? ok)();
    },
  } as unknown as ConstructorParameters<typeof GithubClient>[0]);
  const pull = { owner: "acme", repo: "app", pull_number: 7 };
  return { client, asked, pull };
}

describe("a read GitHub didn't answer", () => {
  it.each([
    ["a dropped connection", DROPPED],
    ["a 502", status(502)],
    ["a 504", status(504)],
  ])("is asked again once after %s", async (_what, first) => {
    const { client, asked, pull } = github(first);
    const res = await client.run((o) => o.rest.pulls.get(pull));
    expect(res.data.title).toBe("A change");
    expect(asked).toEqual(["GET /repos/acme/app/pulls/7", "GET /repos/acme/app/pulls/7"]);
  });

  it("is asked again once for a GraphQL query too, and not for a mutation", async () => {
    const query = github(DROPPED);
    await query.client.graphql("query { viewer { login } }", {});
    expect(query.asked).toHaveLength(2);
    const mutation = github(DROPPED);
    await expect(mutation.client.graphql("mutation { x }", {})).rejects.toThrow(/fetch failed/);
    expect(mutation.asked).toHaveLength(1);
  });

  it("fails after the second time, and at once when asking again can't help", async () => {
    const down = github(DROPPED, DROPPED);
    await expect(down.client.run((o) => o.rest.pulls.get(down.pull))).rejects.toMatchObject({
      status: 502,
      code: "github_error",
    });
    expect(down.asked).toHaveLength(2);
    for (const answer of [status(404), status(500), status(503, { "retry-after": "60" })]) {
      const one = github(answer);
      await expect(one.client.run((o) => o.rest.pulls.get(one.pull))).rejects.toThrow();
      expect(one.asked).toHaveLength(1);
    }
  });

  it("never sends a write twice", async () => {
    for (const answer of [DROPPED, status(502)]) {
      const { client, asked, pull } = github(answer);
      await expect(client.run((o) => o.rest.pulls.merge(pull))).rejects.toThrow();
      expect(asked).toEqual(["PUT /repos/acme/app/pulls/7/merge"]);
    }
  });
});

describe("an answer of 502", () => {
  it("is in the server's log with its request and cause; an ordinary refusal isn't", async () => {
    const lines: string[] = [];
    const app = new Hono()
      .onError((error, c) => errorResponse(error, c, (line) => lines.push(line)))
      .get("/prs/:id", () => {
        throw new ServiceError(502, "github_error", "GitHub request failed: fetch failed");
      })
      .get("/busy", () => {
        throw conflict("Still running");
      });
    expect((await app.request("/prs/p%3A7?token=secret")).status).toBe(502);
    expect((await app.request("/busy")).status).toBe(409);
    expect(lines).toEqual([
      "api: GET /prs/p%3A7 answered 502 (github_error): GitHub request failed: fetch failed",
    ]);
  });
});
