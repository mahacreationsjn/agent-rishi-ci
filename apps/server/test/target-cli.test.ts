import type {
  PmModelChoice,
  Project,
  ProviderIssue,
  ProviderStatus,
  Session,
} from "@agent-rishi/contracts";
import { describe, expect, it, vi } from "vitest";
import type { RunnerPort } from "../src/services/runner-port";
import type { StoredStartMeta } from "../src/services/sessions/repo";
import { cliFromSettings, cliThere, problemThere } from "../src/services/sessions/target-cli";

/** An agent's CLI on the WSL or SSH target its project runs on (`docs/remote-runners.md` §8.1). */

const WINDOWS_COPY: ProviderIssue = {
  code: "detect_failed",
  message: "This is the Windows OpenCode (/mnt/c/x/opencode), which can't be used from WSL.",
  fix: { kind: "install", command: "npm install -g @opencode/cli" },
};

const status = (providerId: string, over: Partial<ProviderStatus> = {}): ProviderStatus => ({
  providerId,
  installed: true,
  version: "2.4.0",
  executablePath: `/home/me/.local/bin/${providerId}`,
  loggedIn: true,
  authMethod: "x",
  account: null,
  loginExpiresAt: null,
  supported: true,
  issues: [],
  checkedAt: "2026-12-31T00:00:00.000Z",
  ...over,
});

const choice = (provider: string, over: Partial<PmModelChoice> = {}): PmModelChoice => ({
  source: `sign-in:${provider}`,
  kind: "sign-in",
  provider,
  connectionId: null,
  connectionName: null,
  model: null,
  toolCheck: null,
  allowedByPolicy: true,
  available: true,
  reason: null,
  inRouting: false,
  isProjectDefault: false,
  ...over,
});

function setup(opts: {
  statuses: ProviderStatus[] | Error;
  choices?: PmModelChoice[];
  backend?: string | null;
  session?: Partial<Session>;
  meta?: Partial<StoredStartMeta>;
  turns?: number;
  sandboxAgents?: boolean;
  during?: (row: { session: Session }) => void;
}) {
  const session = {
    id: "s1",
    role: "agent",
    projectId: "p1",
    provider: "opencode",
    model: "opencode/free",
    effort: "high",
    status: "starting",
    resumeToken: null,
    ...opts.session,
  } as Session;
  const row = { session, startMeta: { cliFromSettings: true, ...opts.meta } as StoredStartMeta };
  const request = vi.fn(async (_command: { name: string }) => {
    opts.during?.(row);
    if (opts.statuses instanceof Error) throw opts.statuses;
    return { statuses: opts.statuses };
  });
  const runner = {
    providers: () =>
      ["claude", "codex", "opencode"].map((id) => ({ id, displayName: id.toUpperCase() })),
    request,
    ...(opts.backend === null ? {} : { remote: () => ({ backend: opts.backend ?? "wsl" }) }),
  } as unknown as RunnerPort;
  const deps = {
    repo: {
      find: () => row,
      turnCount: () => opts.turns ?? 0,
      update: (_id: string, change: (s: Session) => Session) => {
        row.session = change(row.session);
        return row.session;
      },
      setStartMeta: (_id: string, change: (m: StoredStartMeta) => StoredStartMeta) => {
        row.startMeta = change(row.startMeta);
      },
    },
    agentChoices: () => opts.choices ?? [choice("opencode"), choice("claude"), choice("codex")],
  } as unknown as Parameters<typeof cliThere>[0];
  const project = { sandboxAgents: opts.sandboxAgents ?? false } as Project;
  return { row, request, run: () => cliThere(deps, runner, session, project) };
}

const windowsOnly = status("opencode", {
  loggedIn: null,
  executablePath: "/mnt/c/x/opencode",
  issues: [WINDOWS_COPY],
});

describe("an agent's CLI on its project's target", () => {
  it("moves to one that is ready there, and says why", async () => {
    const t = setup({
      statuses: [windowsOnly, status("claude", { loggedIn: false }), status("codex")],
    });
    const moved = await t.run();
    expect(moved).toMatchObject({ provider: "codex", model: null, effort: null });
    expect(t.row.session.provider).toBe("codex");
    expect(t.row.startMeta.routing).toEqual({
      role: "agent",
      chosen: { source: "sign-in:codex", model: null, label: "CODEX sign-in" },
      skipped: [
        {
          choice: { source: "sign-in:opencode", model: "opencode/free" },
          label: "OPENCODE sign-in",
          reason: "not_ready",
          detail: "This is the Windows OpenCode (/mnt/c/x/opencode), which can't be used from WSL",
          until: null,
        },
      ],
    });
    expect(t.request).toHaveBeenCalledWith(
      { name: "provider.detect", refreshModels: false },
      expect.any(Number),
    );
  });

  it("stays when it can run there", async () => {
    const t = setup({ statuses: [status("opencode"), status("claude")] });
    expect(await t.run()).toBe(t.row.session);
    expect(t.row.session.provider).toBe("opencode");
    expect(t.row.startMeta.routing).toBeUndefined();
  });

  it("stays when nothing else is ready there, so the start says what is wrong", async () => {
    const t = setup({ statuses: [windowsOnly, status("claude", { installed: false })] });
    expect((await t.run()).provider).toBe("opencode");
  });

  it("passes over one whose sign-in there isn't known", async () => {
    const t = setup({
      statuses: [windowsOnly, status("claude", { loggedIn: null }), status("codex")],
    });
    expect((await t.run()).provider).toBe("codex");
  });

  it("stays when the target doesn't answer", async () => {
    const t = setup({ statuses: new Error("timed out") });
    expect((await t.run()).provider).toBe("opencode");
  });

  it("only moves to a choice the owner allows and that can take work now", async () => {
    const t = setup({
      statuses: [windowsOnly, status("claude"), status("codex")],
      choices: [
        choice("opencode"),
        choice("claude", { allowedByPolicy: false }),
        choice("codex", { available: false, reason: "at its usage limit" }),
      ],
    });
    expect((await t.run()).provider).toBe("opencode");
  });

  it("keeps to the routing list when there is one", async () => {
    const t = setup({
      statuses: [windowsOnly, status("claude"), status("codex")],
      choices: [
        choice("opencode", { inRouting: true }),
        choice("claude"),
        choice("codex", { inRouting: true, model: "gpt-6-luna" }),
      ],
    });
    expect(await t.run()).toMatchObject({ provider: "codex", model: "gpt-6-luna" });
  });

  it("never moves to a connection, which costs money", async () => {
    const t = setup({
      statuses: [windowsOnly, status("claude")],
      choices: [
        choice("claude", { kind: "connection", source: "connection:c1", connectionId: "c1" }),
      ],
    });
    expect((await t.run()).provider).toBe("opencode");
  });

  it.each([
    ["the CLI was named by whoever started it", { meta: { cliFromSettings: undefined } }],
    ["it runs on a connection", { session: { connectionId: "c1" } }],
    ["it is a team's", { session: { team: {} as Session["team"] } }],
    ["it was open before", { session: { resumeToken: "t" } }],
    ["it had a turn", { turns: 1 }],
    ["it runs on this computer", { backend: null }],
    ["it runs in a container", { backend: "docker" }],
  ])("doesn't ask when %s", async (_name, over) => {
    const t = setup({ statuses: [windowsOnly, status("claude")], ...over });
    expect((await t.run()).provider).toBe("opencode");
    expect(t.request).not.toHaveBeenCalled();
  });

  it("leaves a session alone that was stopped meanwhile", async () => {
    const t = setup({
      statuses: [windowsOnly, status("claude")],
      during: (row) => {
        row.session = { ...row.session, status: "stopped" };
      },
    });
    expect((await t.run()).provider).toBe("opencode");
    expect(t.row.session).toMatchObject({ provider: "opencode", status: "stopped" });
  });

  it("counts a Windows copy as unusable in the agent sandbox", async () => {
    const copy = status("opencode", { executablePath: "/mnt/c/x/opencode" });
    const statuses = [copy, status("claude")];
    expect((await setup({ statuses }).run()).provider).toBe("opencode");
    expect((await setup({ statuses, sandboxAgents: true }).run()).provider).toBe("claude");
    const both = [copy, status("claude", { executablePath: "/mnt/c/x/claude" }), status("codex")];
    expect((await setup({ statuses: both, sandboxAgents: true }).run()).provider).toBe("codex");
  });
});

describe("why a CLI can't run on a target", () => {
  const issue = (code: ProviderIssue["code"], over: Partial<ProviderIssue> = {}) => ({
    issues: [{ code, message: `${code}.`, ...over }],
  });

  it.each([
    ["not installed", { installed: false, ...issue("not_installed") }, "not_installed"],
    ["broken", { installed: false, ...issue("broken_install") }, "broken_install"],
    ["signed out", { loggedIn: false, ...issue("not_logged_in") }, "not_logged_in"],
    [
      "too old to run",
      issue("version_unsupported", { minVersion: "2.0.0" }),
      "version_unsupported",
    ],
    ["a copy that can't be used", { loggedIn: null, issues: [WINDOWS_COPY] }, /Windows OpenCode/],
    ["signed out, without a reason", { loggedIn: false }, /isn't signed in/],
    ["not installed, without a reason", { installed: false }, /isn't installed/],
  ])("%s", (_name, over, why) => {
    expect(problemThere(status("x", over as Partial<ProviderStatus>), false)).toMatch(why);
  });

  it.each([
    ["an older version that still runs", issue("version_unsupported")],
    ["a login that ends soon", issue("login_expiring")],
    ["a check that failed for a moment", { loggedIn: null, ...issue("detect_failed") }],
  ])("not for %s", (_name, over) => {
    expect(problemThere(status("x", over as Partial<ProviderStatus>), false)).toBeNull();
  });
});

describe("a start that leaves the CLI to settings", () => {
  const req = { role: "agent", projectId: "p1" } as Parameters<typeof cliFromSettings>[0];

  it("is an agent's in a project that names none, or a PM's with the project's policy", () => {
    expect(cliFromSettings(req)).toBe(true);
    expect(cliFromSettings({ ...req, provider: "auto" })).toBe(true);
    expect(cliFromSettings({ ...req, provider: "codex" }, { pmPolicyFallback: true })).toBe(true);
  });

  it("isn't one that names its CLI, model or connection, nor a role's, team's or factory's", () => {
    expect(cliFromSettings({ ...req, provider: "codex" })).toBe(false);
    expect(cliFromSettings({ ...req, model: "m" })).toBe(false);
    expect(cliFromSettings({ ...req, connectionId: "c1" })).toBe(false);
    expect(cliFromSettings({ ...req, role: "pm" })).toBe(false);
    expect(cliFromSettings({ ...req, projectId: null })).toBe(false);
    expect(cliFromSettings(req, { team: {} })).toBe(false);
    expect(cliFromSettings(req, { factoryAdmission: true })).toBe(false);
  });
});
