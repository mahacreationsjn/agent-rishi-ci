import type { FactoryItem } from "@agent-rishi/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  commentersText,
  isTrustedCommenter,
  untrustedCommenters,
} from "../src/services/factory/comment-trust";
import type { FactoryContext } from "../src/services/factory/context";
import type { Commenter } from "../src/services/factory/github-port";

const NOW = "2026-11-10T10:00:00.000Z";

type CommentTarget = Pick<FactoryItem, "id" | "projectId" | "issue" | "pr"> &
  Partial<Pick<FactoryItem, "earlierPrs" | "rebuiltFrom" | "nudges">>;

function item(overrides: Partial<CommentTarget> = {}): CommentTarget {
  return {
    id: "item-1",
    projectId: "project-1",
    issue: { number: 5, url: "https://github.com/acme/app/issues/5" },
    pr: { number: 9, url: "https://github.com/acme/app/pull/9", state: "open" },
    ...overrides,
  };
}

const commenter = (
  login: string | null,
  association: Commenter["association"] = "none",
): Commenter => ({ login, association });

interface CtxOptions {
  githubProject?: boolean;
  viewer?: string | null;
  trustedAuthors?: string[];
  seen?: Array<{ login: string; on: number[] }>;
  itemExists?: boolean;
  commenters?: (projectId: string, number: number, opts: { pr: boolean }) => Promise<Commenter[]>;
  isGithubProject?: (projectId: string) => boolean;
  viewerLogin?: () => Promise<string | null>;
  log?: (message: string) => void;
}

function makeContext(options: CtxOptions = {}) {
  const existing = {
    id: "item-1",
    projectId: "project-1",
    seenCommenters: options.seen ?? [],
  } as FactoryItem;
  const itemMock = vi.fn((_id: string): FactoryItem | undefined =>
    options.itemExists === false ? undefined : existing,
  );
  const updateItem = vi.fn(
    (_id: string, change: (current: FactoryItem) => FactoryItem, _opts?: { touch?: boolean }) => {
      const next = change(existing);
      itemMock.mockReturnValue(next);
      return next;
    },
  );
  const commenters = vi.fn(
    options.commenters ??
      (async (_projectId: string, _number: number, _opts: { pr: boolean }) => []),
  );
  const isGithubProject = vi.fn(options.isGithubProject ?? (() => options.githubProject ?? true));
  const viewerLogin = vi.fn(options.viewerLogin ?? (async () => options.viewer ?? "viewer"));
  const get = vi.fn((_projectId: string) => ({
    factoryLimits: { trustedAuthors: options.trustedAuthors ?? [] },
  }));
  const log = vi.fn(options.log ?? (() => {}));

  const ctx = {
    github: { isGithubProject, viewerLogin, commenters },
    projects: { get },
    store: { item: itemMock, updateItem },
    log,
  } as unknown as FactoryContext;

  return {
    ctx,
    existing,
    commenters,
    isGithubProject,
    viewerLogin,
    get,
    itemMock,
    updateItem,
    log,
  };
}

describe("comment trust", () => {
  it("formats no, one, and several untrusted commenters", () => {
    expect(commentersText([])).toBe("");
    expect(commentersText([{ login: "@mallory", on: [3] }])).toBe("@mallory (on #3)");
    expect(commentersText([{ login: "@mallory", on: [3, 12] }])).toBe("@mallory (on #3, #12)");
    expect(
      commentersText([
        { login: "@mallory", on: [3, 12] },
        { login: "@eve", on: [12] },
      ]),
    ).toBe("@mallory (on #3, #12) and @eve (on #12)");
    expect(
      commentersText([
        { login: "@mallory", on: [3] },
        { login: "@eve", on: [4] },
        { login: "@ghost", on: [5] },
      ]),
    ).toBe("@mallory (on #3), @eve (on #4) and @ghost (on #5)");
  });

  it("trusts commenters with repository write access or a trusted login", () => {
    const trusted = new Set(["ana", "viewer"]);
    expect(isTrustedCommenter(commenter("mallory", "owner"), trusted)).toBe(true);
    expect(isTrustedCommenter(commenter("mallory", "member"), trusted)).toBe(true);
    expect(isTrustedCommenter(commenter("mallory", "collaborator"), trusted)).toBe(true);
    expect(isTrustedCommenter(commenter("mallory", "none"), trusted)).toBe(false);
    expect(isTrustedCommenter(commenter("mallory", "contributor"), trusted)).toBe(false);
    expect(isTrustedCommenter(commenter("mallory", "first_timer"), trusted)).toBe(false);
    expect(isTrustedCommenter(commenter("ANA", "none"), trusted)).toBe(true);
    expect(isTrustedCommenter(commenter("@Ana", "none"), trusted)).toBe(true);
    expect(isTrustedCommenter(commenter(null, "none"), trusted)).toBe(false);
  });

  it("returns nothing for work without an issue or pull request, or outside GitHub", async () => {
    const empty = makeContext();
    expect(
      await untrustedCommenters(empty.ctx, {
        id: "item-1",
        projectId: "project-1",
        issue: null,
        pr: null,
      }),
    ).toEqual([]);
    expect(empty.isGithubProject).not.toHaveBeenCalled();
    expect(empty.viewerLogin).not.toHaveBeenCalled();
    expect(empty.commenters).not.toHaveBeenCalled();

    const notGithub = makeContext({ githubProject: false });
    expect(await untrustedCommenters(notGithub.ctx, item())).toEqual([]);
    expect(notGithub.isGithubProject).toHaveBeenCalledWith("project-1");
    expect(notGithub.viewerLogin).not.toHaveBeenCalled();
    expect(notGithub.commenters).not.toHaveBeenCalled();
  });

  it("checks the issue, current PR, earlier PRs, rebuilt PR, and superseded PRs once each", async () => {
    const { ctx, commenters } = makeContext();
    const target = item({
      earlierPrs: [7, 7],
      rebuiltFrom: {
        number: 8,
        url: "https://github.com/acme/app/pull/8",
        state: "closed",
      },
      nudges: {
        supersede_6: NOW,
        supersede_nope: NOW,
        supersede_0: NOW,
        other: NOW,
        supersede_8: NOW,
      },
    });

    expect(await untrustedCommenters(ctx, target)).toEqual([]);
    expect(commenters.mock.calls).toEqual([
      ["project-1", 5, { pr: false }],
      ["project-1", 9, { pr: true }],
      ["project-1", 7, { pr: true }],
      ["project-1", 8, { pr: true }],
      ["project-1", 6, { pr: true }],
    ]);
  });

  it("keeps only untrusted fresh and seen commenters, deduplicating their numbers", async () => {
    const { ctx, existing, updateItem } = makeContext({
      viewer: "ViewerAcct",
      trustedAuthors: ["Ana"],
      seen: [
        { login: "@mallory", on: [4, 5] },
        { login: "@ghost", on: [5] },
        { login: "@oldfriend", on: [5] },
      ],
      commenters: async (_projectId, number, opts) => {
        if (number === 5 && !opts.pr) {
          return [
            commenter("vieweracct", "none"),
            commenter("ANA", "none"),
            commenter("maintainer", "collaborator"),
            commenter("member", "member"),
            commenter("mallory", "none"),
            commenter("eve", "none"),
            commenter(null, "none"),
            commenter("eve", "contributor"),
            commenter(null, "none"),
          ];
        }
        return number === 9
          ? [commenter("mallory", "none"), commenter(null, "none"), commenter("eve", "none")]
          : [];
      },
    });
    const target = item();

    const result = await untrustedCommenters(ctx, target);
    expect(result).toEqual([
      { login: "@mallory", on: [4, 5, 9] },
      { login: "@ghost", on: [5, 9] },
      { login: "@oldfriend", on: [5] },
      { login: "@eve", on: [5, 9] },
    ]);

    expect(updateItem).toHaveBeenCalledTimes(1);
    expect(updateItem.mock.calls[0]?.[0]).toBe("item-1");
    expect(updateItem.mock.calls[0]?.[2]).toEqual({ touch: false });
    const change = updateItem.mock.calls[0]?.[1] as (current: FactoryItem) => FactoryItem;
    expect(change({ ...existing, seenCommenters: [] })).toMatchObject({
      seenCommenters: result,
    });
  });

  it("drops seen names the project trusts now and persists nothing when all are trusted", async () => {
    const { ctx, updateItem } = makeContext({
      trustedAuthors: ["mallory"],
      seen: [
        { login: "@mallory", on: [5] },
        { login: "@ghost", on: [5] },
      ],
      commenters: async () => [commenter("mallory", "none"), commenter("maintainer", "member")],
    });

    expect(await untrustedCommenters(ctx, item())).toEqual([{ login: "@ghost", on: [5] }]);
    expect(updateItem).toHaveBeenCalledTimes(1);

    const allTrusted = makeContext({
      trustedAuthors: ["mallory"],
      seen: [{ login: "@mallory", on: [5] }],
      commenters: async () => [commenter("mallory", "none")],
    });
    expect(await untrustedCommenters(allTrusted.ctx, item())).toEqual([]);
    expect(allTrusted.updateItem).not.toHaveBeenCalled();
  });

  it("returns discovered commenters without persisting when the item is gone", async () => {
    const { ctx, updateItem } = makeContext({
      itemExists: false,
      commenters: async (_projectId, number, opts) =>
        number === 9 && opts.pr ? [commenter("mallory", "none")] : [],
    });

    expect(await untrustedCommenters(ctx, item())).toEqual([{ login: "@mallory", on: [9] }]);
    expect(updateItem).not.toHaveBeenCalled();
  });

  it("returns null and logs when GitHub cannot be read", async () => {
    const { ctx, log, updateItem } = makeContext({
      commenters: async () => {
        throw new Error("rate limited");
      },
    });

    expect(await untrustedCommenters(ctx, item())).toBeNull();
    expect(log).toHaveBeenCalledWith("factory: item-1: reading who commented: rate limited");
    expect(updateItem).not.toHaveBeenCalled();
  });
});
