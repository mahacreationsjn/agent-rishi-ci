import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaultSessionEnv } from "../src/services/vault/session-env";
import { connectionEnv, providerStub } from "./support/connection-env";

/** Environment secrets reach the sessions their grants cover, and no others (`foundation.md` §3). */

type Env = Awaited<ReturnType<typeof connectionEnv>>;
let env: Env;
let secrets: VaultSessionEnv;
beforeEach(async () => {
  env = await connectionEnv(providerStub(() => ({})).fetch);
  secrets = new VaultSessionEnv({ vault: env.vault });
});
afterEach(() => env.dispose());

const session = (over: object = {}) => ({
  id: "s1",
  role: "agent",
  projectId: "p1",
  provider: "claude",
  ...over,
});
const add = (envName: string, value = `${envName}-value-1`) =>
  env.vault.create({ kind: "env-secret", name: envName, envName, value }).id;
const grant = (itemId: string, over: object = {}) =>
  env.vault.grant({ itemId, role: "agent", projectId: "p1", ...over }).id;
const actions = () =>
  env.vault
    .audit({ limit: 50 })
    .filter((e) => e.sessionId)
    .map((e) => `${e.action} ${e.itemName}`);

describe("environment secrets in sessions", () => {
  it("go to a session a grant covers, with the use on record", () => {
    grant(add("DATABASE_URL"));
    add("NOT_GRANTED");
    expect(secrets.open(session())).toEqual({ DATABASE_URL: "DATABASE_URL-value-1" });
    expect(actions()).toEqual(["item.used DATABASE_URL"]);
    for (const other of [{ role: "pm" }, { projectId: "p2" }, { projectId: null }]) {
      expect(secrets.open(session(other))).toEqual({});
    }
    expect(actions()).toHaveLength(1);
  });

  it("follow a role template's grant, and end with the grant", () => {
    grant(add("STAGING_KEY"), { role: "tester" });
    expect(secrets.open(session())).toEqual({});
    expect(secrets.open(session({ team: { roleId: "tester" } }))).toHaveProperty("STAGING_KEY");
    const soon = new Date(Date.now() + 40).toISOString();
    grant(add("SHORT_LIVED"), { expiresAt: soon });
    expect(secrets.open(session())).toHaveProperty("SHORT_LIVED");
    while (new Date().toISOString() <= soon);
    expect(secrets.open(session())).toEqual({});
  });

  it("never go where the grant is for something else, nor when they are integration tokens", () => {
    const id = add("MCP_TOKEN");
    env.vault.grant({ itemId: id, role: "agent", projectId: "p1", destination: "mcp:search" });
    const github = add("AGENT_RISHI_GITHUB_ISSUES_TOKEN");
    env.vault.grant({
      itemId: github,
      role: "agent",
      projectId: "p1",
      destination: "mcp:github-issues:acme/app",
    });
    expect(secrets.open(session())).toEqual({});
  });

  it("never change which account an agent's CLI signs in with, or how it runs", () => {
    for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "PATH", "NODE_OPTIONS"])
      grant(add(name));
    // The key of the CLI's own provider would move the session, and its bill, to that key.
    expect(Object.keys(secrets.open(session()))).toEqual(["OPENAI_API_KEY"]);
    expect(Object.keys(secrets.open(session({ provider: "codex" })))).toEqual([
      "ANTHROPIC_API_KEY",
    ]);
    expect(actions()).toContain("item.use_refused ANTHROPIC_API_KEY");
    expect(actions()).toContain("item.use_refused PATH");
    const why = env.vault
      .audit({ limit: 50 })
      .find((e) => e.itemName === "ANTHROPIC_API_KEY" && e.action === "item.use_refused");
    expect(why?.detail).toMatch(/sign/);
  });

  it("use the newest of two items with one name", () => {
    grant(add("API_TOKEN", "older-value-1"));
    const newer = add("API_TOKEN", "newer-value-1");
    grant(newer);
    env.vault.update(newer, { value: "newest-value-1" });
    expect(secrets.open(session())).toEqual({ API_TOKEN: "newest-value-1" });
  });

  it("open the session again before its next turn when what it may use has changed", () => {
    const id = add("DATABASE_URL");
    const given = grant(id);
    expect(secrets.stale(session())).toBe(true); // Nobody knows what it was opened with.
    secrets.open(session());
    expect(secrets.stale(session())).toBe(false);
    env.vault.update(id, { value: "another-value-1" });
    expect(secrets.stale(session())).toBe(true);
    expect(secrets.stale(session(), true)).toBe(true);
    secrets.open(session());
    // A new grant waits for the next turn; one taken away ends the running process.
    grant(add("SECOND"));
    expect(secrets.stale(session())).toBe(true);
    expect(secrets.stale(session(), true)).toBe(false);
    env.vault.revoke(given);
    expect(secrets.stale(session(), true)).toBe(true);
  });

  it("knows after a restart of the server that a session was given one", () => {
    const given = grant(add("DATABASE_URL"));
    secrets.open(session());
    const restarted = new VaultSessionEnv({ vault: env.vault });
    expect(restarted.stale(session(), true)).toBe(false);
    expect(restarted.stale(session({ id: "never-given", projectId: "p9" }))).toBe(false);
    env.vault.revoke(given);
    expect(restarted.stale(session(), true)).toBe(true);
    expect(restarted.stale(session())).toBe(true);
  });
});
