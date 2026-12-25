import type { Project } from "@agent-rishi/contracts";
import { isTrustedCommenter } from "../factory/comment-trust";
import type { FactoryGithub } from "../factory/github-port";
import { hasWriteAccess, isTrustedAuthor, trustedLogins } from "../factory/trust";
import { isUnattendedIssue } from "../github/issues";

/** What GitHub is asked to decide whether someone is trusted. */
export type TriageGithub = Pick<FactoryGithub, "viewerLogin" | "issueAuthor" | "commenters">;

/** An issue's author and text as last synced; null when it wasn't. */
export interface SyncedText {
  author: string | null;
  body: string | null;
}

/** Whether an issue's author may have work started for them without asking. */
export interface AuthorTrust {
  trusted: boolean;
  author: string | null;
  /** GitHub answered the write-access question (false: it could not be checked). */
  checked: boolean;
  /** The project manager wrote the issue in a turn the user didn't start. */
  unattended?: boolean;
  /** Someone the project doesn't trust who commented on it (`workTrust`). */
  commenter?: string;
}

/** What the inbox item says when the author is not trusted. */
export function untrustedNote({ author, checked, unattended, commenter }: AuthorTrust): string {
  if (commenter) {
    return `${commenter} commented on it, who has no write access to the repository and is not a trusted author, so Agent Rishi won't start work on it without you.`;
  }
  if (unattended) {
    return "The project manager wrote this issue in a turn you didn't start, so Agent Rishi won't start work on it without you.";
  }
  const who = author ? `@${author}` : "an unknown author";
  return checked
    ? `Opened by ${who}, who has no write access to the repository and is not a trusted author, so Agent Rishi won't start work on it without you.`
    : `Opened by ${who}, who is not a trusted author. Agent Rishi couldn't check their write access on GitHub, so it won't start work on it without you.`;
}

/**
 * Who may have work started for them with nobody asked (§10): the project's trusted authors, the
 * account Agent Rishi uses on GitHub, and people with write access to the repository.
 */
export class AuthorTrustCheck {
  constructor(private readonly github: TriageGithub) {}

  /**
   * Whether work may start on an issue with nobody asked: its author is trusted, and so is
   * everyone who commented, whose text the PM judged it by and the agent will read too.
   */
  async work(project: Project, number: number, synced: SyncedText): Promise<AuthorTrust> {
    const trust = await this.author(project, number, synced);
    if (!trust.trusted) return trust;
    try {
      const trusted = await this.trustedIn(project);
      const comments = await this.github.commenters(project.id, number, { pr: false });
      const stranger = comments.find((c) => !isTrustedCommenter(c, trusted));
      if (!stranger) return trust;
      return { ...trust, trusted: false, commenter: `@${stranger.login ?? "ghost"}` };
    } catch {
      return { ...trust, trusted: false, checked: false };
    }
  }

  /** Whether text by `author`, on an issue or pull request or in a comment there, may start work. */
  async mayStartWork(
    project: Project,
    author: string | null,
    on: { number: number; comment: boolean },
  ): Promise<boolean> {
    if (!author) return false;
    if (isTrustedAuthor(author, await this.trustedIn(project))) return true;
    if (!on.comment) return (await this.authorTrust(project, on.number, author)).trusted;
    const all = await this.github.commenters(project.id, on.number, { pr: false }).catch(() => []);
    return all.some(
      (c) => c.login?.toLowerCase() === author.toLowerCase() && hasWriteAccess(c.association),
    );
  }

  private async trustedIn(project: Project): Promise<Set<string>> {
    const viewer = await this.github.viewerLogin().catch(() => null);
    return trustedLogins(project.factoryLimits, viewer);
  }

  /**
   * Whether the author of issue `number` is trusted, by the rule triage uses. The PM's
   * `start_session` checks it in turns the user's own message didn't start (#137).
   */
  async author(
    project: Project,
    number: number,
    { author, body }: SyncedText,
  ): Promise<AuthorTrust> {
    if (isUnattendedIssue(body)) {
      return { trusted: false, author, checked: true, unattended: true };
    }
    return this.authorTrust(project, number, author);
  }

  /**
   * Whether the issue's author is trusted: a trusted author of the project, the account
   * Agent Rishi uses on GitHub, or someone with write access to the repository. Unknown authors,
   * and authors whose access GitHub can't confirm right now, are not.
   */
  private async authorTrust(
    project: Project,
    number: number,
    synced: string | null,
  ): Promise<AuthorTrust> {
    const logins = await this.trustedIn(project);
    if (isTrustedAuthor(synced, logins)) return { trusted: true, author: synced, checked: true };
    const live = await this.github.issueAuthor(project.id, number).catch(() => null);
    const author = live?.login ?? synced;
    if (!live) return { trusted: false, author, checked: false };
    const trusted = isTrustedAuthor(author, logins) || hasWriteAccess(live.association);
    return { trusted, author, checked: true };
  }
}
