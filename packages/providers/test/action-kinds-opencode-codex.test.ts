import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionOptions, ToolKindRule } from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { CodexUtilityModel } from "../src/codex/one-shot";
import { CodexSession } from "../src/codex/session";
import { OpenCodeAdapter } from "../src/opencode/adapter";
import { approvalItem } from "../src/opencode/approvals";
import { mcpPermission, SESSION_PERMISSIONS, sessionPermissions } from "../src/opencode/config";
import { OpenCodePolicy } from "../src/opencode/policy";
import type { OcPermissionRequest } from "../src/opencode/protocol";

/** Policy action kinds on OpenCode, and Codex closing in time (`docs/foundation.md` §7, F9c). */

const RULES: ToolKindRule[] = [
  { server: "mail", tool: "send_email", kind: "outbound-message" },
  { server: "team", tool: "*", kind: "publish" },
  { server: "team mail", tool: "*", kind: "money" },
];

const ask = (action: string): { request: OcPermissionRequest } => ({
  request: { id: "p1", sessionID: "s", action, resources: ["*"] },
});

describe("OpenCode: declared tools", () => {
  it("name OpenCode's own permissions, and make each ask with Code Mode off", () => {
    expect(mcpPermission("mail", "send_email")).toBe("mail_send_email");
    expect(mcpPermission("team mail", "*")).toBe("team_mail_*");
    expect(mcpPermission("a.b", "c/d")).toBe("a_b_c_d");
    expect(sessionPermissions([])).toEqual([...SESSION_PERMISSIONS]);
    expect(sessionPermissions(RULES).slice(SESSION_PERMISSIONS.length)).toEqual([
      { action: "execute", resource: "*", effect: "deny" },
      { action: "mail_send_email", resource: "*", effect: "ask" },
      { action: "team_*", resource: "*", effect: "ask" },
      { action: "team_mail_*", resource: "*", effect: "ask" },
    ]);
  });

  it("ask the owner at Full, past an earlier allowance; the longest server's * wins", () => {
    const p = new OpenCodePolicy("full", { cwd: tmpdir(), extraRoots: [] }, false, []);
    p.allowForSession(ask("mail_send_email"));
    p.setToolKinds(RULES);
    expect(p.decide(ask("mail_send_email"))).toMatchObject({
      kind: "ask",
      action: "tool",
      actionKind: "outbound-message",
    });
    expect(p.kindOf(ask("team_mail_refund"))).toMatchObject({ kind: "money", tool: "refund" });
    expect(p.kindOf(ask("team_release"))?.kind).toBe("publish");
    expect(p.kindOf(ask("mail_read"))).toBeNull();
    expect(p.kindOf(ask("shell"))).toBeNull();
    p.allowForSession(ask("team_release"));
    expect(p.decide(ask("team_release")).kind).toBe("ask");
  });

  it("are refused in a read-only session, and the card offers only Allow once and Deny", () => {
    const ro = new OpenCodePolicy("auto", { cwd: tmpdir(), extraRoots: [] }, true, RULES);
    expect(ro.decide(ask("mail_send_email")).kind).toBe("deny");
    const p = new OpenCodePolicy("auto", { cwd: tmpdir(), extraRoots: [] }, false, RULES);
    const call = ask("mail_send_email");
    const decision = p.decide(call);
    if (decision.kind !== "ask") throw new Error("expected an ask");
    expect(approvalItem(call, decision, tmpdir())).toMatchObject({
      actionKind: "outbound-message",
      options: ["allow_once", "deny"],
    });
  });

  it("and every other MCP tool ask in a read-only session, but for Agent Rishi's own servers", () => {
    const rules = sessionPermissions(
      [],
      [
        { transport: "http", name: "agent-rishi", url: "http://127.0.0.1/mcp", trusted: true },
        { transport: "http", name: "tracker", url: "http://127.0.0.1/mcp" },
      ],
    );
    // OpenCode's rule: the last one that matches decides.
    const effect = (action: string) =>
      rules.findLast((r) => new RegExp(`^${r.action.replaceAll("*", ".*")}$`).test(action))?.effect;
    // A tool of the repository's own has a bare name.
    const asked = ["tracker_close", "external_directory", "edit", "read", "grep", "deploy"];
    expect(asked.map(effect)).toEqual(asked.map(() => "ask"));
    expect(["glob", "todowrite", "question"].map(effect)).toEqual(Array(3).fill("allow"));
    expect(effect("agent-rishi_ask_user")).toBe("allow");
    expect(effect("execute")).toBe("deny");

    const policy = new OpenCodePolicy("auto", { cwd: tmpdir(), extraRoots: [] }, true);
    expect(policy.decide(ask("tracker_close")).kind).toBe("deny");
    expect(policy.decide(ask("deploy")).kind).toBe("deny");
    policy.allowForSession(ask("tracker_close"));
    expect(policy.decide(ask("tracker_close")).kind).toBe("deny");
    const agent = new OpenCodePolicy("auto", { cwd: tmpdir(), extraRoots: [] });
    expect(agent.decide(ask("tracker_close")).kind).toBe("ask");
  });

  it("aren't claimed yet: saved approvals, plugins and older child sessions can skip the ask", () => {
    expect(new OpenCodeAdapter().capabilities().toolKinds ?? false).toBe(false);
  });
});

const fakeCodex = {
  kind: "node-script" as const,
  path: process.execPath,
  script: join(import.meta.dirname, "fixtures", "fake-codex", "app-server.mjs"),
};
const base: SessionOptions = {
  sessionId: "s1",
  role: "agent",
  cwd: tmpdir(),
  autonomy: "full",
  mcpServers: [],
  additionalDirectories: [],
  planMode: false,
};
const logged = (file: string): string[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { method: string }).method)
    : [];

afterEach(() => {
  delete process.env.FAKE_CODEX_LOG;
});

describe("Codex: closed in time", () => {
  it("starts no turn when the session is closed while app-server starts", async () => {
    const log = join(mkdtempSync(join(tmpdir(), "agent-rishi-codex-close-")), "requests.log");
    process.env.FAKE_CODEX_LOG = log;
    const session = new CodexSession(base, { executable: fakeCodex });
    const sent = session.send({ text: "hi", attachments: [] });
    await session.close();
    await expect(sent).rejects.toMatchObject({ code: "closed" });
    await new Promise((r) => setTimeout(r, 300));
    expect(logged(log)).not.toContain("turn/start");
  });

  it("ends a utility job aborted while app-server never answers its handshake", async () => {
    process.env.FAKE_CODEX_MODEL_LIST = "hang";
    try {
      const utility = new CodexUtilityModel(() => fakeCodex);
      const job = new AbortController();
      const run = utility.runOneShot({ prompt: "hi", timeoutMs: 60_000, signal: job.signal });
      setTimeout(() => job.abort(new Error("Tool kinds were declared")), 200);
      const started = Date.now();
      await expect(run).rejects.toThrow("Tool kinds were declared");
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      delete process.env.FAKE_CODEX_MODEL_LIST;
    }
  });

  it("starts no utility turn once its job is aborted", async () => {
    const log = join(mkdtempSync(join(tmpdir(), "agent-rishi-codex-abort-")), "requests.log");
    process.env.FAKE_CODEX_LOG = log;
    const utility = new CodexUtilityModel(() => fakeCodex);
    const job = new AbortController();
    const run = utility.runOneShot({ prompt: "hi", timeoutMs: 10_000, signal: job.signal });
    job.abort(new Error("Tool kinds were declared"));
    await expect(run).rejects.toThrow("Tool kinds were declared");
    await new Promise((r) => setTimeout(r, 300));
    expect(logged(log)).not.toContain("turn/start");
  });
});
