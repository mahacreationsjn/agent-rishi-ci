import {
  envSecretWithheld,
  isGithubCommentCredential,
  isGithubIssuesCredential,
  type VaultItem,
} from "@agent-rishi/contracts";
import { errorMessage } from "../errors";
import { isRemoteRunner, type RunnerRouter } from "../runner-port";
import { allows } from "./grants";
import type { VaultService, VaultUse } from "./vault-service";

/** The session an environment is made for. */
export interface EnvSession {
  id: string;
  role: string;
  projectId: string | null;
  provider: string;
  /** A team's session goes by its role template, as for connections. */
  team?: { roleId: string } | null;
}

type EnvItem = Extract<VaultItem, { kind: "env-secret" }>;

/** What a session may use now, or was given: each item's id, with its last change. */
type Given = Map<string, string | null>;

const useOf = (s: EnvSession): VaultUse => ({
  role: s.team?.roleId ?? s.role,
  projectId: s.projectId,
  destination: null,
  sessionId: s.id,
});

/**
 * The Vault's environment secrets for agent sessions (`docs/foundation.md` §3.1): a session gets
 * each one that a grant covers by role and project. They go into its CLI's environment, so the
 * commands it runs can use them. A CLI reads its environment once, when it opens, so a session
 * whose secrets changed is opened again before its next turn, and at once when one was taken away.
 */
export class VaultSessionEnv {
  /** What each session opened by this server was given. */
  private readonly opened = new Map<string, Given>();

  constructor(
    private readonly deps: {
      vault: Pick<VaultService, "status" | "list" | "listGrants" | "use" | "refuse" | "usedBy">;
      /** Whether the session runs on this computer; another one is never given a secret. */
      local?: (sessionId: string) => boolean;
      now?: () => Date;
      log?: (message: string) => void;
    },
  ) {}

  /** The variables for a session that opens now; every use is recorded, and so is every refusal. */
  open(session: EnvSession): Record<string, string> {
    const env: Record<string, string> = {};
    const given: Given = new Map();
    for (const item of this.granted(session)) {
      const why = envSecretWithheld(item.envName, session.provider);
      if (why) {
        this.deps.vault.refuse(item.id, useOf(session), `not given to the session: ${why}`);
        continue;
      }
      try {
        env[item.envName] = this.deps.vault.use(item.id, useOf(session));
        given.set(item.id, item.updatedAt);
      } catch (error) {
        this.deps.log?.(`session ${session.id}: ${item.envName}: ${errorMessage(error)}`);
      }
    }
    this.opened.set(session.id, given);
    return env;
  }

  /**
   * Whether the session's process has an environment it shouldn't have any more. `running`: only
   * when something it was given was taken away or replaced; a new grant waits for the next turn.
   */
  stale(session: EnvSession, running = false): boolean {
    if (this.deps.local?.(session.id) === false) return false;
    const known = this.opened.get(session.id);
    // After a restart of the server, the record of uses says what it was given.
    const given: Given =
      known ?? new Map(this.deps.vault.usedBy(session.id).map((id) => [id, null]));
    const now: Given = new Map(
      this.granted(session)
        .filter((i) => !envSecretWithheld(i.envName, session.provider))
        .map((i) => [i.id, i.updatedAt]),
    );
    const withdrawn = [...given].some(
      ([id, at]) => !now.has(id) || (at !== null && now.get(id) !== at),
    );
    if (withdrawn || running) return withdrawn;
    return known === undefined ? now.size > 0 : [...now.keys()].some((id) => !given.has(id));
  }

  /** The secrets a grant covers, one for each variable: the item changed last. */
  private granted(session: EnvSession): EnvItem[] {
    if (this.deps.vault.status().state !== "ready") return [];
    const at = (this.deps.now?.() ?? new Date()).toISOString();
    const byName = new Map<string, EnvItem>();
    for (const item of this.deps.vault.list()) {
      if (item.kind !== "env-secret" || !item.readable) continue;
      if (isGithubIssuesCredential(item) || isGithubCommentCredential(item)) continue;
      if (!this.deps.vault.listGrants(item.id).some((g) => allows(g, useOf(session), at))) continue;
      const other = byName.get(item.envName);
      if (!other || other.updatedAt <= item.updatedAt) byName.set(item.envName, item);
    }
    return [...byName.values()];
  }
}

/** The server's own: a session on another computer's runner is left out. */
export const sessionEnvOf = (
  vault: VaultService,
  runners: Pick<RunnerRouter, "forSession">,
  log?: (message: string) => void,
): VaultSessionEnv =>
  new VaultSessionEnv({ vault, log, local: (id) => !isRemoteRunner(runners.forSession(id)) });
