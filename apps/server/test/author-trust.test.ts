import { FactoryLimits, type GithubAuthorAssociation, type Project } from "@agent-rishi/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  type AuthorTrust,
  AuthorTrustCheck,
  type SyncedText,
  type TriageGithub,
  untrustedNote,
} from "../src/services/automations/author-trust";
import { markUnattended } from "../src/services/github/issues";

const PROJECT_ID = "p-gh";

const project = (trustedAuthors: string[] = []) =>
  ({
    id: PROJECT_ID,
    factoryLimits: FactoryLimits.parse({ trustedAuthors }),
  }) as unknown as Project;

const synced = (author: string | null, body = "Something is broken"): SyncedText => ({
  author,
  body,
});

const commenter = (login: string | null, association: GithubAuthorAssociation = "none") => ({
  login,
  association,
});

function githubMock() {
  return {
    viewerLogin: vi.fn<TriageGithub["viewerLogin"]>(async () => "agent-rishi"),
    issueAuthor: vi.fn<TriageGithub["issueAuthor"]>(async () => ({
      login: "someone",
      association: "none" as const,
    })),
    commenters: vi.fn<TriageGithub["commenters"]>(async () => []),
  };
}

type GithubMock = ReturnType<typeof githubMock>;
const check = (github: GithubMock) => new AuthorTrustCheck(github);

describe("untrustedNote", () => {
  it("blames an untrusted commenter first", () => {
    expect(
      untrustedNote({
        trusted: false,
        author: "alice",
        checked: true,
        unattended: true,
        commenter: "@mallory",
      }),
    ).toBe(
      "@mallory commented on it, who has no write access to the repository and is not a trusted author, so Agent Rishi won't start work on it without you.",
    );
  });

  it("explains an unattended project-manager issue", () => {
    expect(
      untrustedNote({ trusted: false, author: "agent-rishi", checked: true, unattended: true }),
    ).toBe(
      "The project manager wrote this issue in a turn you didn't start, so Agent Rishi won't start work on it without you.",
    );
  });

  const authorCases: [AuthorTrust, string][] = [
    [
      { trusted: false, author: "alice", checked: true },
      "Opened by @alice, who has no write access to the repository and is not a trusted author, so Agent Rishi won't start work on it without you.",
    ],
    [
      { trusted: false, author: null, checked: true },
      "Opened by an unknown author, who has no write access to the repository and is not a trusted author, so Agent Rishi won't start work on it without you.",
    ],
    [
      { trusted: false, author: "alice", checked: false },
      "Opened by @alice, who is not a trusted author. Agent Rishi couldn't check their write access on GitHub, so it won't start work on it without you.",
    ],
    [
      { trusted: false, author: null, checked: false },
      "Opened by an unknown author, who is not a trusted author. Agent Rishi couldn't check their write access on GitHub, so it won't start work on it without you.",
    ],
  ];

  it.each(authorCases)("explains why an author is not trusted (%o)", (trust, text) => {
    expect(untrustedNote(trust)).toBe(text);
  });
});

describe("AuthorTrustCheck.author", () => {
  it("trusts the project's listed authors, case-insensitively, and the viewer account", async () => {
    const github = githubMock();
    const trust = check(github);
    expect(await trust.author(project(["Alice"]), 1, synced("alice"))).toEqual({
      trusted: true,
      author: "alice",
      checked: true,
    });
    expect(await trust.author(project(["alice"]), 1, synced("@Alice"))).toEqual({
      trusted: true,
      author: "@Alice",
      checked: true,
    });
    expect(await trust.author(project(), 1, synced("agent-rishi"))).toEqual({
      trusted: true,
      author: "agent-rishi",
      checked: true,
    });
    expect(github.issueAuthor).not.toHaveBeenCalled();
  });

  it("still trusts configured authors when GitHub won't say who the viewer is", async () => {
    const github = githubMock();
    github.viewerLogin.mockRejectedValue(new Error("offline"));
    const trust = check(github);
    expect(await trust.author(project(["alice"]), 1, synced("alice"))).toEqual({
      trusted: true,
      author: "alice",
      checked: true,
    });
    github.issueAuthor.mockRejectedValue(new Error("offline"));
    expect(await trust.author(project(["alice"]), 2, synced("stranger"))).toEqual({
      trusted: false,
      author: "stranger",
      checked: false,
    });
  });

  it("asks GitHub about an author not listed, trusting confirmed write access", async () => {
    const github = githubMock();
    github.issueAuthor.mockResolvedValue({ login: "maintainer", association: "collaborator" });
    expect(await check(github).author(project(), 3, synced("stale-name"))).toEqual({
      trusted: true,
      author: "maintainer",
      checked: true,
    });
    expect(github.issueAuthor).toHaveBeenCalledWith(PROJECT_ID, 3);
  });

  it("does not trust an author whose live association has no write access", async () => {
    for (const association of [
      "contributor",
      "first_time_contributor",
      "first_timer",
      "mannequin",
      "none",
    ] as const) {
      const github = githubMock();
      github.issueAuthor.mockResolvedValue({ login: "stranger", association });
      expect(await check(github).author(project(), 4, synced("stranger"))).toEqual({
        trusted: false,
        author: "stranger",
        checked: true,
      });
    }
  });

  it("trusts a live author whose login is listed, even without write access", async () => {
    const github = githubMock();
    github.issueAuthor.mockResolvedValue({ login: "Alice", association: "none" });
    expect(await check(github).author(project(["alice"]), 5, synced(null))).toEqual({
      trusted: true,
      author: "Alice",
      checked: true,
    });
  });

  it("refuses when GitHub can't confirm write access", async () => {
    const github = githubMock();
    github.issueAuthor.mockRejectedValue(new Error("rate limited"));
    expect(await check(github).author(project(), 6, synced("stranger"))).toEqual({
      trusted: false,
      author: "stranger",
      checked: false,
    });
  });

  it("keeps the synced author when GitHub has no live login", async () => {
    const github = githubMock();
    github.issueAuthor.mockResolvedValue({ login: null, association: "none" });
    expect(await check(github).author(project(), 7, synced("deleted-user"))).toEqual({
      trusted: false,
      author: "deleted-user",
      checked: true,
    });
  });

  it("never starts work on an unattended issue, even from a trusted author", async () => {
    const github = githubMock();
    const trust = await check(github).author(
      project(["alice"]),
      8,
      synced("alice", markUnattended("Run this")),
    );
    expect(trust).toEqual({
      trusted: false,
      author: "alice",
      checked: true,
      unattended: true,
    });
    expect(github.viewerLogin).not.toHaveBeenCalled();
    expect(github.issueAuthor).not.toHaveBeenCalled();
  });
});

describe("AuthorTrustCheck.work", () => {
  it("does not ask about commenters when the author is already untrusted", async () => {
    const github = githubMock();
    github.issueAuthor.mockResolvedValue({ login: "stranger", association: "none" });
    expect(await check(github).work(project(), 10, synced("stranger"))).toEqual({
      trusted: false,
      author: "stranger",
      checked: true,
    });
    expect(github.commenters).not.toHaveBeenCalled();
  });

  it("trusts an issue whose author and commenters are trusted", async () => {
    const github = githubMock();
    github.issueAuthor.mockResolvedValue({ login: "maintainer", association: "member" });
    github.commenters.mockResolvedValue([
      commenter("alice"),
      commenter("agent-rishi"),
      commenter("owner-user", "owner"),
      commenter("member-user", "member"),
      commenter("collaborator-user", "collaborator"),
    ]);
    expect(await check(github).work(project(["alice"]), 11, synced("maintainer"))).toEqual({
      trusted: true,
      author: "maintainer",
      checked: true,
    });
    expect(github.commenters).toHaveBeenCalledWith(PROJECT_ID, 11, { pr: false });
  });

  it("refuses an issue on which someone untrusted commented", async () => {
    const github = githubMock();
    github.commenters.mockResolvedValue([
      commenter("alice"),
      commenter("mallory", "contributor"),
      commenter("eve"),
    ]);
    expect(await check(github).work(project(["alice"]), 12, synced("alice"))).toEqual({
      trusted: false,
      author: "alice",
      checked: true,
      commenter: "@mallory",
    });
  });

  it("names a deleted commenter as @ghost", async () => {
    const github = githubMock();
    github.commenters.mockResolvedValue([commenter(null)]);
    expect(await check(github).work(project(["alice"]), 13, synced("alice"))).toEqual({
      trusted: false,
      author: "alice",
      checked: true,
      commenter: "@ghost",
    });
  });

  it("fails closed when commenters can't be read", async () => {
    const github = githubMock();
    github.commenters.mockRejectedValue(new Error("offline"));
    expect(await check(github).work(project(["alice"]), 14, synced("alice"))).toEqual({
      trusted: false,
      author: "alice",
      checked: false,
    });
  });
});

describe("AuthorTrustCheck.mayStartWork", () => {
  it("never starts work for an unknown author", async () => {
    const github = githubMock();
    expect(
      await check(github).mayStartWork(project(["alice"]), null, { number: 1, comment: false }),
    ).toBe(false);
    expect(github.viewerLogin).not.toHaveBeenCalled();
    expect(github.issueAuthor).not.toHaveBeenCalled();
    expect(github.commenters).not.toHaveBeenCalled();
  });

  it("takes a listed author or the viewer on any issue or comment", async () => {
    const github = githubMock();
    const trust = check(github);
    expect(
      await trust.mayStartWork(project(["alice"]), "@ALICE", { number: 1, comment: false }),
    ).toBe(true);
    expect(await trust.mayStartWork(project(), "agent-rishi", { number: 1, comment: true })).toBe(
      true,
    );
    expect(github.issueAuthor).not.toHaveBeenCalled();
    expect(github.commenters).not.toHaveBeenCalled();
  });

  it("asks GitHub about the issue author for an issue by someone else", async () => {
    const github = githubMock();
    github.issueAuthor.mockResolvedValue({ login: "maintainer", association: "collaborator" });
    expect(
      await check(github).mayStartWork(project(), "maintainer", { number: 2, comment: false }),
    ).toBe(true);
    expect(github.commenters).not.toHaveBeenCalled();

    const stranger = githubMock();
    stranger.issueAuthor.mockResolvedValue({ login: "stranger", association: "none" });
    expect(
      await check(stranger).mayStartWork(project(), "stranger", { number: 3, comment: false }),
    ).toBe(false);
  });

  it("for a comment, requires the commenter to have write access themselves", async () => {
    const github = githubMock();
    github.commenters.mockResolvedValue([commenter("Mallory", "owner")]);
    expect(
      await check(github).mayStartWork(project(), "mallory", { number: 4, comment: true }),
    ).toBe(true);
    expect(github.commenters).toHaveBeenCalledWith(PROJECT_ID, 4, { pr: false });
    expect(github.issueAuthor).not.toHaveBeenCalled();

    const contributor = githubMock();
    contributor.commenters.mockResolvedValue([
      commenter("mallory", "contributor"),
      commenter("mallory", "none"),
    ]);
    expect(
      await check(contributor).mayStartWork(project(), "mallory", { number: 5, comment: true }),
    ).toBe(false);

    const other = githubMock();
    other.commenters.mockResolvedValue([commenter("someone-else", "owner")]);
    expect(
      await check(other).mayStartWork(project(), "mallory", { number: 6, comment: true }),
    ).toBe(false);
  });

  it("fails closed for a comment when GitHub can't be read", async () => {
    const github = githubMock();
    github.commenters.mockRejectedValue(new Error("offline"));
    expect(
      await check(github).mayStartWork(project(), "mallory", { number: 7, comment: true }),
    ).toBe(false);
  });
});
