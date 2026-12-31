import type { GithubService } from "../github/github-service";
import { authorAssociation } from "../github/graphql";
import { confirmedAssociation } from "../github/write-access";
import type { Commenter } from "./github-port";

/**
 * Who commented on an issue or pull request, for the factory's trust checks (`comment-trust.ts`):
 * on a public repository anyone can comment, and builders and reviewers read what they wrote.
 */

/** What GitHub's comment and review listings say about their author. */
interface Authored {
  id?: number;
  body?: string | null;
  path?: string;
  user?: { login: string } | null;
  author_association?: string | null;
}

const commenter =
  (kind: "c" | "r" | "i") =>
  (c: Authored): Commenter => ({
    login: c.user?.login ?? null,
    association: authorAssociation(c.author_association),
    ...(c.id !== undefined && { id: `${kind}${c.id}` }),
    ...(c.body ? { body: c.body } : {}),
    ...(c.path ? { path: c.path } : {}),
  });

/**
 * One entry per comment on the issue or pull request's conversation and, for a pull request
 * (`pr`), per review and review comment.
 */
export async function commenters(
  github: GithubService,
  projectId: string,
  number: number,
  pr: boolean,
): Promise<Commenter[]> {
  const { owner, repo } = github.githubRepo(projectId);
  const found = await github.client.run(async (o) => {
    const page = { owner, repo, per_page: 100 } as const;
    const conversation = await o.paginate(o.rest.issues.listComments, {
      ...page,
      issue_number: number,
    });
    if (!pr) return conversation.map(commenter("c"));
    const [reviews, inline] = await Promise.all([
      o.paginate(o.rest.pulls.listReviews, { ...page, pull_number: number }),
      o.paginate(o.rest.pulls.listReviewComments, { ...page, pull_number: number }),
    ]);
    return [
      ...conversation.map(commenter("c")),
      ...reviews.map(commenter("r")),
      ...inline.map(commenter("i")),
    ];
  });
  for (const c of found) {
    c.association = await confirmedAssociation(
      github.client,
      { owner, repo },
      c.login,
      c.association,
    );
  }
  return found;
}
