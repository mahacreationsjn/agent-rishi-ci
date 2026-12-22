import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GithubClient } from "../src/services/github/client";
import { fetchPullRequests } from "../src/services/github/graphql";
import { confirmedAssociation } from "../src/services/github/write-access";

/**
 * GitHub calls everyone in the owning organization a member and everyone invited a collaborator,
 * also with read access only: they are trusted only when GitHub confirms they can write.
 */

const repo = { owner: "acme", repo: "app", remoteUrl: "x", defaultBranch: "main" };
let answer: { status: number; body: unknown };
let asked: string[];
let client: GithubClient;

beforeEach(() => {
  answer = { status: 200, body: { permission: "write" } };
  asked = [];
  client = new GithubClient({
    auth: { token: async () => ({ value: "t" }), lastReason: () => null, invalidate: () => {} },
    fetch: async (input: unknown) => {
      const path = new URL(String(input)).pathname;
      if (path === "/graphql") {
        const review = { id: "r", author: { login: "bob" }, authorAssociation: "MEMBER" };
        const pr1 = { reviews: { nodes: [review] } };
        return Response.json({ data: { viewer: { login: "me" }, repository: { pr1 } } });
      }
      asked.push(path);
      return Response.json(answer.body, { status: answer.status });
    },
  } as unknown as ConstructorParameters<typeof GithubClient>[0]);
});
afterEach(() => vi.useRealTimers());

describe("confirmedAssociation", () => {
  it("keeps members and collaborators who can write", async () => {
    expect(await confirmedAssociation(client, repo, "bob", "member")).toBe("member");
    answer.body = { permission: "admin" };
    expect(await confirmedAssociation(client, repo, "ann", "collaborator")).toBe("collaborator");
    expect(asked[0]).toBe("/repos/acme/app/collaborators/bob/permission");
  });

  it("trusts nobody who can only read, or whose access GitHub doesn't confirm", async () => {
    answer.body = { permission: "read" };
    expect(await confirmedAssociation(client, repo, "bob", "member")).toBe("none");
    for (const status of [403, 404]) {
      answer = { status, body: { message: "no" } };
      expect(await confirmedAssociation(client, repo, `u${status}`, "collaborator")).toBe("none");
    }
    expect(await confirmedAssociation(client, repo, null, "member")).toBe("none");
  });

  it("fails when GitHub can't be read, and asks again later", async () => {
    answer = { status: 502, body: { message: "Bad gateway" } };
    await expect(confirmedAssociation(client, repo, "bob", "member")).rejects.toThrow();
    answer = { status: 200, body: { permission: "write" } };
    expect(await confirmedAssociation(client, repo, "bob", "member")).toBe("member");
  });

  it("doesn't ask about anyone else, and asks once in five minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    expect(await confirmedAssociation(client, repo, "acme", "owner")).toBe("owner");
    expect(await confirmedAssociation(client, repo, "eve", "none")).toBe("none");
    expect(asked).toEqual([]);
    await confirmedAssociation(client, repo, "bob", "member");
    answer.body = { permission: "read" };
    expect(await confirmedAssociation(client, repo, "Bob", "member")).toBe("member");
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
    expect(await confirmedAssociation(client, repo, "bob", "member")).toBe("none");
  });

  it("is applied to the reviews of a pull request", async () => {
    answer.body = { permission: "read" };
    const [pr] = await fetchPullRequests(client, "acme", "app", [1]);
    expect(pr?.node.reviews.nodes[0]?.authorAssociation).toBe("none");
  });
});
