import { randomBytes } from "node:crypto";
import type {
  ApiProvider,
  BudgetHold,
  BudgetTarget,
  Connection,
  ConnectionLevel,
  CreateConnectionRequest,
  LocalOwner,
  ModelToolCheck,
  Role,
  Session,
  SessionApiConnection,
  TeamSession,
  UpdateConnectionRequest,
} from "@agent-rishi/contracts";
import {
  CreateConnectionRequest as CreateConnectionSchema,
  connectionKind,
  isGithubIssuesCredential,
} from "@agent-rishi/contracts";
import { eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { connections } from "../../db/schema";
import { badRequest, errorMessage, notFound, ServiceError } from "../errors";
import type { VaultService } from "../vault/vault-service";
import { modelChecks, modelLimits, models, passingCheck } from "./connection-models";
import { KeyUnavailable } from "./key-unavailable";
import { asItIs } from "./lost-key";
import { baseUrlFor, listModels, ModelListError, privateAddress } from "./model-list";
import { checkToolUse, type ToolCheckOutcome } from "./tool-check";

export interface ConnectionServiceDeps {
  db: Db;
  vault: VaultService;
  owner: LocalOwner;
  /** Model listing transport (tests point it at a stub). */
  fetch?: typeof fetch;
  /** Budget gate (§8, F10b): checked before a session's first tool-call check makes a request. */
  budgetGate?: (target: BudgetTarget) => BudgetHold[];
  now?: () => Date;
  log?: (message: string) => void;
}

type Row = typeof connections.$inferSelect;

/** The Vault destination a connection's key is granted for. */
export const connectionDestination = (id: string) => `connection:${id}`;

/** Who a key is read for: a session's role and project, or no one (a check from Settings). */
interface KeyUse {
  role: string | null;
  projectId: string | null;
  sessionId?: string;
}
const SETTINGS_USE: KeyUse = { role: null, projectId: null };

/** A session a tool-call check runs for, audited with it. */
export interface ToolCheckSession {
  id: string;
  role: string;
  projectId: string | null;
}

/** The parts of a session that decide which key it may use. */
type KeySession = Pick<Session, "id" | "projectId"> & {
  role: string;
  connectionId?: string | null;
  team?: TeamSession | null;
};

/**
 * API-key and OpenAI-compatible connections (`docs/foundation.md` §4): stored, checked by
 * listing their models (no tokens), and levelled `configured`, `credential_found` or
 * `verified`.
 *
 * Choosing a Vault key for a connection grants it for that connection only, and only that
 * grant lets the connection send it: one the owner made for something else doesn't. The grant
 * shows in the Vault; removing it there stops the key being sent. A new address withdraws the
 * grant, so a key never follows an edited URL to another host without being chosen again.
 */
export class ConnectionService {
  /** Tool-call checks running now, by connection, model and fingerprint: one at a time each. */
  private readonly toolChecks = new Map<string, Promise<void>>();
  private budgetGateFn: ((target: BudgetTarget) => BudgetHold[]) | undefined;
  private onChangedFn: (() => void) | undefined;
  /** What each session's process was opened with (`keyStamp`). */
  private readonly sessionKeys = new Map<string, string | null>();

  constructor(private readonly deps: ConnectionServiceDeps) {
    this.budgetGateFn = deps.budgetGate;
  }

  /** Wire the budget gate after `UsageService` is built (§8, F10b). */
  setBudgetGate(fn: (target: BudgetTarget) => BudgetHold[]): void {
    this.budgetGateFn = fn;
  }

  /** Register a listener called after a connection changes state (verified, models, checks). */
  setOnChanged(fn: () => void): void {
    this.onChangedFn = fn;
  }

  private now(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  /**
   * What a check's result belongs to: the connection as last changed (any edit, choosing the
   * same key again included), its address, the Vault item and that item's last change (a new
   * value under the same item). A result for anything else is dropped; so is a passing one once
   * the connection's own grant is gone (`stillGranted`).
   */
  private fingerprint(row: Pick<Row, "updatedAt" | "baseUrl" | "vaultItemId">): string {
    let changed = row.updatedAt;
    if (row.vaultItemId) {
      try {
        changed += `\n${this.deps.vault.get(row.vaultItemId).updatedAt}`;
      } catch {
        changed += "\ngone";
      }
    }
    return `${row.baseUrl ?? ""}\n${row.vaultItemId ?? ""}\n${changed}`;
  }

  list(): Connection[] {
    return this.deps.db
      .select()
      .from(connections)
      .orderBy(connections.createdAt)
      .all()
      .map((row) => this.shown(row));
  }

  /** Whether its models run on this computer or a private network, so using them costs nothing. */
  isLocal(id: string): boolean {
    const { provider, baseUrl } = this.list().find((c) => c.id === id) ?? {};
    return provider === "openai-compatible" && !!baseUrl && privateAddress(new URL(baseUrl));
  }

  get(id: string): Connection {
    return this.shown(this.row(id));
  }

  private shown(row: Row): Connection {
    return asItIs(toConnection(row), this.stillGranted(row), this.deps.vault, this.now());
  }

  /** Save a connection and check it straight away. */
  async create(input: CreateConnectionRequest): Promise<Connection> {
    const req = CreateConnectionSchema.parse(input);
    if (req.vaultItemId) this.checkKey(req.vaultItemId, req.provider);
    assertTransport(req.provider, req.baseUrl, req.vaultItemId);
    const at = this.now();
    const row: Row = {
      id: `con_${randomBytes(16).toString("hex")}`,
      name: req.name,
      provider: req.provider,
      kind: connectionKind(req.provider),
      baseUrl: req.baseUrl,
      vaultItemId: req.vaultItemId,
      owner: this.deps.owner.id,
      scope: "personal",
      createdAt: at,
      updatedAt: at,
      level: req.vaultItemId ? "credential_found" : "configured",
      verifiedAt: null,
      lastCheckAt: null,
      lastCheckOk: null,
      lastCheckMessage: null,
      models: "[]",
      manualModels: "[]",
      modelChecks: "{}",
      verifiedBy: null,
    };
    this.deps.db.insert(connections).values(row).run();
    if (req.vaultItemId) this.grantKey(row.id, req.vaultItemId);
    return this.check(row.id);
  }

  /**
   * Change a connection. Choosing a key, even the one it has, grants it again (after a grant
   * was removed in the Vault) and checks. A new address alone withdraws the key's grant and
   * clears verification: the key must be chosen again to be sent there.
   */
  async update(id: string, req: UpdateConnectionRequest): Promise<Connection> {
    const row = this.row(id);
    const provider = row.provider as ApiProvider;
    const at = this.now();
    const next: Partial<Row> = { updatedAt: at };
    if (req.name !== undefined) next.name = req.name;
    const baseChanged = req.baseUrl !== undefined && req.baseUrl !== row.baseUrl;
    if (baseChanged) {
      if (provider === "openai-compatible" && req.baseUrl === null) {
        throw badRequest("An OpenAI-compatible connection needs its base URL");
      }
      next.baseUrl = req.baseUrl ?? null;
    }
    const keyChosen = req.vaultItemId !== undefined;
    if (keyChosen) {
      if (req.vaultItemId === null && provider !== "openai-compatible") {
        throw badRequest("This provider needs an API key from the Vault");
      }
      if (req.vaultItemId) this.checkKey(req.vaultItemId, provider);
      next.vaultItemId = req.vaultItemId ?? null;
    }
    const key = keyChosen ? (req.vaultItemId ?? null) : row.vaultItemId;
    const base = baseChanged ? (req.baseUrl ?? null) : row.baseUrl;
    if (baseChanged || keyChosen) assertTransport(provider, base, key);
    if (req.manualModels !== undefined) {
      next.manualModels = JSON.stringify([...new Set(req.manualModels)]);
    }
    if (baseChanged || keyChosen) {
      // Whatever was verified or checked was for the old address or key.
      Object.assign(next, {
        level: key ? "credential_found" : "configured",
        verifiedAt: null,
        verifiedBy: null,
        modelChecks: "{}",
      });
    }
    this.deps.db.update(connections).set(next).where(eq(connections.id, id)).run();
    // Hand-entered models changed: one that passed the tool-call check may have gone.
    if (req.manualModels !== undefined && !(baseChanged || keyChosen)) this.settleToolVerified(id);
    if (keyChosen || baseChanged) this.revokeKey(id, row.vaultItemId);
    if (keyChosen && key) this.grantKey(id, key);
    if (keyChosen || (baseChanged && !key)) return this.check(id);
    if (baseChanged && key) {
      this.save(id, {
        level: "configured",
        lastCheckAt: at,
        lastCheckOk: false,
        lastCheckMessage:
          "The address changed, so its key is no longer granted. Choose the key again to send it to the new address.",
      });
    }
    return this.get(id);
  }

  /**
   * What a session on this connection is opened with: its resolved base URL and its key, read
   * from the Vault for this one start (or resume) and audited against the session. Refused
   * (`connection_key_unavailable`) when the connection's own grant is gone or the Vault can't
   * give the key; the start then fails and says why. Checked as it is now, not as it was when
   * the session was made: a connection no longer verified (its address changed, say), or one
   * that no longer lists the session's model, is refused too.
   */
  teamConnectionAllowed(
    team: TeamSession,
    projectId: string | null,
    connectionId: string | null,
  ): boolean {
    if (team.teamId === "planning") return true;
    const declared = team.permissions?.vaultItemIds ?? [];
    const integrationItems = declared.length
      ? new Set(
          this.deps.vault
            .list()
            .filter(isGithubIssuesCredential)
            .map((item) => item.id),
        )
      : new Set<string>();
    const items = declared.filter((id) => !integrationItems.has(id));
    if (!connectionId) return items.length === 0;
    const row = this.deps.db
      .select()
      .from(connections)
      .where(eq(connections.id, connectionId))
      .get();
    if (!row) return false;
    if (!row.vaultItemId) return items.length === 0;
    if (this.deps.vault.status().state !== "ready") return false;
    return (
      items.includes(row.vaultItemId) &&
      this.teamGrant(row.id, row.vaultItemId, team.roleId, projectId) !== undefined
    );
  }

  /** The pre-existing connection grant can be broad. YAML roles require an exact owner grant. */
  private teamGrant(id: string, itemId: string, role: string, projectId: string | null) {
    if (!projectId) return undefined;
    const at = this.now();
    return this.deps.vault
      .listGrants(itemId)
      .find(
        (grant) =>
          grant.owner === this.deps.owner.id &&
          grant.role === role &&
          grant.projectId === projectId &&
          grant.destination === connectionDestination(id) &&
          (grant.expiresAt === null || grant.expiresAt > at),
      );
  }

  /**
   * What a session on a connection may use now: its address, and its key as last changed under
   * the grant that gives it. Null when it may not use the connection at all.
   */
  private keyStamp(session: KeySession): string | null {
    const id = session.connectionId;
    const row = id && this.deps.db.select().from(connections).where(eq(connections.id, id)).get();
    if (!row) return null;
    const address = baseUrlFor(row.provider as ApiProvider, row.baseUrl);
    const itemId = row.vaultItemId;
    if (!itemId) return address;
    const team = session.team?.teamId !== "planning" ? session.team : undefined;
    const { projectId } = session;
    try {
      const grant = team
        ? this.teamGrant(row.id, itemId, team.roleId, projectId)?.id
        : this.ownGrant(row.id, itemId, { role: session.role, projectId, sessionId: session.id });
      return grant
        ? [address, itemId, this.deps.vault.get(itemId).updatedAt, grant].join("\n")
        : null;
    } catch {
      return null;
    }
  }

  /**
   * Whether a session's process holds a key or address it may not use any more: the grant was
   * removed or ended, the key or the connection was changed or deleted. Unknown after a restart of
   * the server, which counts as stale before a turn, and for one that runs (`running`) only when
   * the connection can't be used at all.
   */
  staleKey(session: KeySession, running = false): boolean {
    if (!session.connectionId) return false;
    const now = this.keyStamp(session);
    const opened = this.sessionKeys.get(session.id);
    return now === null || (opened === undefined ? !running : opened !== now);
  }

  sessionConnection(session: {
    id: string;
    connectionId: string;
    role: string;
    projectId: string | null;
    model?: string | null;
    team?: TeamSession | null;
    /** Send the models' limits too: only to a runner that knows them (`modelLimits`). */
    limits?: boolean;
  }): SessionApiConnection {
    const row = this.row(session.connectionId);
    const provider = row.provider as ApiProvider;
    if (row.level !== "verified") {
      throw badRequest(
        `${row.name} isn't verified any more. Check it in Settings › Connections.`,
        "connection_not_verified",
      );
    }
    if (session.model && !models(row).some((m) => m.id === session.model)) {
      throw badRequest(
        `${row.name} doesn't list the model ${session.model} any more`,
        "connection_model_unknown",
      );
    }
    const baseUrl = baseUrlFor(provider, row.baseUrl);
    if (!baseUrl) throw badRequest(`${row.name} has no base URL`, "connection_key_unavailable");
    let key: string | null = null;
    const team = session.team?.teamId !== "planning" ? session.team : undefined;
    if (team && !this.teamConnectionAllowed(team, session.projectId, row.id)) {
      throw new ServiceError(
        403,
        "team_vault_grant_needed",
        "The model connection needs an owner Vault grant for this role and project.",
      );
    }
    if (row.vaultItemId) {
      const use = {
        role: team?.roleId ?? session.role,
        projectId: session.projectId,
        sessionId: session.id,
      };
      const grantId = team
        ? this.teamGrant(row.id, row.vaultItemId, team.roleId, session.projectId)?.id
        : this.ownGrant(row.id, row.vaultItemId, use);
      if (!grantId) {
        throw badRequest(
          `${row.name}'s key isn't granted to it any more. Choose the key again in Settings › Connections.`,
          "connection_key_unavailable",
        );
      }
      try {
        key = this.useKey(row.id, row.vaultItemId, grantId, use);
      } catch (error) {
        throw badRequest(
          `${row.name}'s key can't be used: ${errorMessage(error)}`,
          "connection_key_unavailable",
        );
      }
    }
    this.sessionKeys.set(session.id, this.keyStamp(session));
    const ids = models(row).map((m) => m.id);
    const limited = session.limits ? { limits: modelLimits(row) } : {};
    return { connectionId: row.id, provider, baseUrl, key, models: ids, ...limited };
  }

  /**
   * Run the tool-call check (§4.2) on one of the connection's models, and keep its result with
   * the model. It sends one short request with the connection's key, which costs a few tokens.
   * A pass also verifies a connection that couldn't list its models (hand-entered ones). A
   * result is kept only while the connection has the address, key and model it ran with. The
   * same model's check already running is waited for rather than sent twice.
   */
  async checkModel(id: string, model: string, session?: ToolCheckSession): Promise<Connection> {
    const row = this.row(id);
    if (!models(row).some((m) => m.id === model)) {
      throw badRequest(`${row.name} doesn't list the model ${model}`, "connection_model_unknown");
    }
    const started = this.fingerprint(row);
    const running = `${id}\n${model}\n${started}`;
    let pending = this.toolChecks.get(running);
    if (!pending) {
      pending = this.runToolCheck(row, model, started, session).finally(() =>
        this.toolChecks.delete(running),
      );
      this.toolChecks.set(running, pending);
    }
    await pending;
    return this.get(id);
  }

  /**
   * The check for a session's model at its first start: run only when the model has none yet,
   * or the last one couldn't tell. Never throws, and never holds up the start: a model that
   * didn't pass still runs, with the warning its picker shows (the owner's choice).
   */
  async ensureToolCheck(connectionId: string, model: string, session: ToolCheckSession) {
    if (this.isBudgetHeld(connectionId, session)) return;
    try {
      const row = this.row(connectionId);
      const last = modelChecks(row).get(model);
      if (last && last.result !== "error") return;
      if (!models(row).some((m) => m.id === model)) return;
      await this.checkModel(connectionId, model, session);
    } catch (error) {
      this.deps.log?.(`connection ${connectionId}: tool-call check failed: ${errorMessage(error)}`);
    }
  }

  private isBudgetHeld(connectionId: string, session: ToolCheckSession | undefined): boolean {
    if (!session || !this.budgetGateFn) return false;
    return (
      this.budgetGateFn({
        projectId: session.projectId,
        role: session.role as Role,
        connection: connectionDestination(connectionId),
        sessionId: session.id,
      }).length > 0
    );
  }

  private async runToolCheck(
    row: Row,
    model: string,
    started: string,
    session: ToolCheckSession | undefined,
  ): Promise<void> {
    const at = this.now();
    const provider = row.provider as ApiProvider;
    const use: KeyUse = session
      ? { role: session.role, projectId: session.projectId, sessionId: session.id }
      : SETTINGS_USE;
    let outcome: ToolCheckOutcome;
    try {
      const base = baseUrlFor(provider, row.baseUrl);
      if (!base) throw new KeyUnavailable("configured", "It needs a base URL.");
      const { key, grantId } = this.readKey(row, use);
      // Synchronous gate check right at the outbound request (§8, F10b): a hold records no
      // failed check and logs nothing as an error.
      if (this.isBudgetHeld(row.id, session)) return;
      const itemId = row.vaultItemId;
      outcome = await checkToolUse({
        provider,
        baseUrl: base,
        key,
        model,
        fetch: this.deps.fetch,
        stillAllowed: () => !itemId || this.ownGrant(row.id, itemId, use) === grantId,
      });
    } catch (error) {
      if (!(error instanceof KeyUnavailable)) throw error;
      outcome = { result: "error", message: error.message };
    }
    this.deps.log?.(`connection ${row.id}: tool-call check of ${model}: ${outcome.result}`);
    this.commitToolCheck(row.id, model, started, { at, ...outcome });
  }

  /** Keep a check's result, if the connection is still what it ran with. */
  private commitToolCheck(id: string, model: string, started: string, check: ModelToolCheck) {
    const current = this.deps.db.select().from(connections).where(eq(connections.id, id)).get();
    if (!current || this.fingerprint(current) !== started || !this.stillGranted(current)) return;
    if (!models(current).some((m) => m.id === model)) return;
    const checks = modelChecks(current);
    checks.set(model, check);
    const values: Partial<Row> = { modelChecks: JSON.stringify(Object.fromEntries(checks)) };
    if (check.result === "passed" && current.level !== "verified") {
      Object.assign(values, {
        level: "verified",
        verifiedAt: check.at,
        verifiedBy: "tool-check",
        lastCheckAt: check.at,
        lastCheckOk: true,
        lastCheckMessage: `Verified: ${model} passed the tool-call check`,
      });
    }
    this.save(id, values);
    this.settleToolVerified(id);
  }

  /**
   * A connection verified by a tool-call check stays verified while one of its models still
   * has an answered check (passed, or failed with the warning that allows); once none does
   * (the model was removed, or its check now can't reach the server) it drops back below
   * `verified`, saying why.
   */
  private settleToolVerified(id: string): void {
    const row = this.row(id);
    if (row.level !== "verified" || row.verifiedBy !== "tool-check") return;
    if (passingCheck(row, true)) return;
    this.save(id, {
      level: row.vaultItemId ? "credential_found" : "configured",
      verifiedAt: null,
      verifiedBy: null,
      lastCheckAt: this.now(),
      lastCheckOk: false,
      lastCheckMessage:
        "None of its models has passed the tool-call check now. Add a model ID and check it.",
    });
  }

  /**
   * The connection's key, read under its own grant for `use` (and audited with it). Throws
   * `KeyUnavailable` in fixed words when the grant or the key is gone.
   */
  private readKey(row: Row, use: KeyUse): { key: string | null; grantId: string | null } {
    const itemId = row.vaultItemId;
    if (!itemId) return { key: null, grantId: null };
    const grantId = this.ownGrant(row.id, itemId, use);
    if (!grantId) {
      throw new KeyUnavailable(
        "configured",
        "Its key isn't granted for this connection any more. Choose the key again to grant it.",
      );
    }
    try {
      return { key: this.useKey(row.id, itemId, grantId, use), grantId };
    } catch (error) {
      const code = error instanceof ServiceError ? error.code : null;
      throw new KeyUnavailable(
        "configured",
        code === "vault_item_not_found"
          ? "Its key was deleted from the Vault. Choose another key."
          : code === "vault_locked" || code === "vault_unavailable"
            ? "The Vault isn't open, so its key can't be read."
            : "Its key can't be read from the Vault. Choose the key again.",
      );
    }
  }

  /** Read the key under the connection's own grant, and no other. */
  private useKey(id: string, itemId: string, grantId: string, use: KeyUse): string {
    return this.deps.vault.use(itemId, {
      role: use.role,
      projectId: use.projectId,
      destination: connectionDestination(id),
      grantId,
      ...(use.sessionId ? { sessionId: use.sessionId } : {}),
    });
  }

  delete(id: string): void {
    const row = this.row(id);
    this.deps.db.delete(connections).where(eq(connections.id, id)).run();
    this.revokeKey(id, row.vaultItemId);
  }

  /**
   * List the connection's models with its key. A passing list makes it `verified`; a refused
   * key, a removed grant or a server without a models endpoint leaves it below that, saying why.
   * A result is kept only if the connection still has the address and key it was checked with.
   * With `quiet` (`ConnectionLists`), only a list that could be read changes anything.
   */
  async check(id: string, quiet = false): Promise<Connection> {
    const row = this.row(id);
    const provider = row.provider as ApiProvider;
    const at = this.now();
    const started = this.fingerprint(row);
    const commit = (values: Partial<Row> | ((current: Row) => Partial<Row>)) => {
      const current = this.deps.db.select().from(connections).where(eq(connections.id, id)).get();
      if (current && this.fingerprint(current) === started) {
        const next = typeof values === "function" ? values(current) : values;
        // A pass that finished after the connection's own grant went verifies nothing.
        const passing = next.level === "verified";
        if (!passing || this.stillGranted(current)) this.save(id, { lastCheckAt: at, ...next });
      }
      return this.get(id);
    };
    const failed = (level: ConnectionLevel, message: string): Partial<Row> => ({
      level,
      verifiedAt: null,
      verifiedBy: null,
      lastCheckOk: false,
      lastCheckMessage: message,
    });
    const fail = (level: ConnectionLevel, message: string) =>
      quiet ? this.get(id) : commit(failed(level, message));
    let key: string | null = null;
    let grantId: string | null = null;
    try {
      ({ key, grantId } = this.readKey(row, SETTINGS_USE));
    } catch (error) {
      if (error instanceof KeyUnavailable) return fail(error.level, error.message);
      throw error;
    }
    const base = baseUrlFor(provider, row.baseUrl);
    if (!base) return fail("configured", "It needs a base URL.");
    const keyLevel: ConnectionLevel = key ? "credential_found" : "configured";
    const itemId = row.vaultItemId;
    try {
      const listed = await listModels({
        provider,
        baseUrl: base,
        key,
        fetch: this.deps.fetch,
        stillAllowed: () => !itemId || this.ownGrant(id, itemId, SETTINGS_USE) === grantId,
      });
      if (quiet && listed.length === 0) return this.get(id);
      return commit({
        level: "verified",
        verifiedAt: at,
        verifiedBy: "list",
        lastCheckOk: true,
        lastCheckMessage: `Listed ${listed.length} ${listed.length === 1 ? "model" : "models"}`,
        models: JSON.stringify(listed),
      });
    } catch (error) {
      if (!(error instanceof ModelListError)) throw error;
      this.deps.log?.(`connection ${id}: ${error.message}`);
      if (error.reason === "unsupported" && !quiet) {
        // Nothing to list: hand-entered models stay, and one that passes the tool-call check
        // verifies the connection (and keeps it verified), as decided when this commits.
        return commit((current) => {
          // Judged by the models it has once this commits: the list is emptied, so a model
          // that was only listed no longer counts.
          const after = { ...current, models: "[]" };
          const kept = current.level === "verified" && current.verifiedBy === "tool-check";
          const passing = passingCheck(after) ?? (kept ? passingCheck(after, true) : null);
          if (!passing) {
            return {
              ...failed(
                keyLevel,
                `${error.message}. Add its model IDs by hand, then check one with the tool-call check.`,
              ),
              models: "[]",
            };
          }
          return {
            level: "verified",
            verifiedAt: passing.check.at,
            verifiedBy: "tool-check",
            lastCheckOk: true,
            lastCheckMessage:
              passing.check.result === "passed"
                ? `${error.message}; verified: ${passing.model} passed the tool-call check`
                : `${error.message}; verified: the server answered ${passing.model}'s tool-call check`,
            models: "[]",
          };
        });
      }
      return fail(keyLevel, error.message);
    }
  }

  private save(id: string, values: Partial<Row>): void {
    this.deps.db.update(connections).set(values).where(eq(connections.id, id)).run();
    this.onChangedFn?.();
  }

  private row(id: string): Row {
    const row = this.deps.db.select().from(connections).where(eq(connections.id, id)).get();
    if (!row) throw notFound("No such connection", "connection_not_found");
    return row;
  }

  /**
   * This connection's own grant for the key that allows `use`: for its destination, not ended,
   * and with any role or project it is bound to matching. Its id, or null. Only this grant lets
   * the connection read the key; a broader one made for something else doesn't.
   */
  private ownGrant(id: string, itemId: string, use: KeyUse): string | null {
    const at = this.now();
    try {
      const grant = this.deps.vault
        .listGrants(itemId)
        .find(
          (g) =>
            g.destination === connectionDestination(id) &&
            (g.expiresAt === null || g.expiresAt > at) &&
            (g.role === null || g.role === use.role) &&
            (g.projectId === null || g.projectId === use.projectId),
        );
      return grant?.id ?? null;
    } catch {
      return null;
    }
  }

  /** Whether a connection with a key still has its own grant for it (one without a key does). */
  private stillGranted(row: Pick<Row, "id" | "vaultItemId">): boolean {
    return !row.vaultItemId || this.granted(row.id, row.vaultItemId);
  }

  /** Whether the connection has a grant of its own for the key, whatever it is bound to. */
  private granted(id: string, itemId: string): boolean {
    const at = this.now();
    try {
      return this.deps.vault
        .listGrants(itemId)
        .some(
          (g) =>
            g.destination === connectionDestination(id) &&
            (g.expiresAt === null || g.expiresAt > at),
        );
    } catch {
      return false;
    }
  }

  /** The key must be an API key, and for this provider unless the server is compatible. */
  private checkKey(itemId: string, provider: ApiProvider): void {
    const item = this.deps.vault.get(itemId);
    if (item.kind !== "api-credential") {
      throw badRequest("Choose an API key, not an environment variable", "connection_key_kind");
    }
    if (provider !== "openai-compatible" && item.provider !== provider) {
      throw badRequest(
        `That key is for ${item.provider}, not ${provider}`,
        "connection_key_provider",
      );
    }
  }

  private grantKey(id: string, itemId: string): void {
    if (!this.granted(id, itemId)) {
      this.deps.vault.grant({ itemId, destination: connectionDestination(id) });
    }
  }

  /** Remove the grants this connection made for its key. */
  private revokeKey(id: string, itemId: string | null): void {
    if (!itemId) return;
    let grants: ReturnType<VaultService["listGrants"]>;
    try {
      grants = this.deps.vault.listGrants(itemId);
    } catch {
      return;
    }
    for (const grant of grants) {
      if (grant.destination === connectionDestination(id)) this.deps.vault.revoke(grant.id);
    }
  }
}

/** A key goes over plain http only to this computer or a private network. */
function assertTransport(provider: ApiProvider, baseUrl: string | null, key: string | null): void {
  const base = baseUrlFor(provider, baseUrl);
  if (!key || !base) return;
  const url = new URL(base);
  if (url.protocol === "http:" && !privateAddress(url)) {
    throw badRequest(
      "A key is sent only over https, except to this computer or a private network",
      "connection_insecure",
    );
  }
}

function toConnection(row: Row): Connection {
  const lastCheck =
    row.lastCheckAt === null
      ? null
      : { at: row.lastCheckAt, ok: row.lastCheckOk === true, message: row.lastCheckMessage ?? "" };
  return {
    id: row.id,
    name: row.name,
    provider: row.provider as ApiProvider,
    kind: row.kind as Connection["kind"],
    baseUrl: row.baseUrl,
    vaultItemId: row.vaultItemId,
    owner: row.owner,
    scope: row.scope as Connection["scope"],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    level: row.level as ConnectionLevel,
    verifiedAt: row.verifiedAt,
    lastCheck,
    models: models(row),
  };
}
