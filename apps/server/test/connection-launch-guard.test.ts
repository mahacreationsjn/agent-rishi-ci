import { join } from "node:path";
import type {
  HandoffSessionRequest,
  Project,
  ProviderInfo,
  ReviewSessionRequest,
  RunnerCommandName,
  RunnerCommandOf,
  Session,
} from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { McpTokenStore } from "../src/mcp/tokens";
import type { ConnectionService } from "../src/services/connections/connection-service";
import type { ProjectService } from "../src/services/projects/project-service";
import type { RunnerPort } from "../src/services/runner-port";
import { forkPlan } from "../src/services/sessions/fork";
import { handoffPlan } from "../src/services/sessions/handoff";
import { SessionLauncher } from "../src/services/sessions/launcher";
import { reviewPlan } from "../src/services/sessions/review";
import { sampleSession } from "./helpers";
import { TEST_KEY } from "./support/connection-env";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

type Command = RunnerCommandOf<RunnerCommandName>;

let env: GithubEnv;
let sent: Command[];
/** Whether the fake runner says it opens sessions on a connection. */
let capable: boolean;
let asked: Array<{ connectionId: string; model?: string | null }>;
/** Whether it knows the models' limits, and whether a start asked for them. */
let knowsLimits: boolean;
let askedLimits: Array<boolean | undefined>;
/** The sessions whose environment secrets were read. */
let opened: string[];
let checks: Array<{ connectionId: string; model: string; sessionId: string; role: string }>;

function launcherWith(refuse = false, remote = false): SessionLauncher {
  const runner = {
    ...(remote ? { remote: () => ({ backend: "ssh" }) } : {}),
    isConnected: () => true,
    runnerId: () => "r1",
    providers: () => [],
    mcpProxyUrl: () => null,
    apiConnections: () => capable,
    modelLimits: () => knowsLimits,
    waitForConnection: async () => true,
    request: (async (command: Command) => {
      sent.push(command);
      if (command.name === "workspace.prepare") return { cwd: env.dir, branch: null };
      if (command.name !== "session.start") return {};
      return { resumeToken: "resume-1" };
    }) as RunnerPort["request"],
  } as unknown as RunnerPort;
  const connections = {
    // A check that never ends: the start must not wait for it.
    ensureToolCheck: (connectionId: string, model: string, s: { id: string; role: string }) => {
      checks.push({ connectionId, model, sessionId: s.id, role: s.role });
      return new Promise<void>(() => {});
    },
    sessionConnection: (s: { connectionId: string; model?: string | null; limits?: boolean }) => {
      askedLimits.push(s.limits);
      asked.push({ connectionId: s.connectionId, model: s.model });
      return {
        connectionId: s.connectionId,
        provider: "anthropic" as const,
        baseUrl: "https://api.anthropic.com/v1",
        key: TEST_KEY,
      };
    },
  } as unknown as ConnectionService;
  return new SessionLauncher({
    repo: env.repo,
    projects: { get: () => env.githubProject } as unknown as ProjectService,
    runner,
    inbox: env.inbox,
    home: env.dir,
    worktreesDir: join(env.dir, "wt"),
    orchestratorDir: join(env.dir, "orchestrator"),
    tokens: new McpTokenStore(env.db.db),
    connections,
    secretEnv: {
      open: (s) => {
        opened.push(s.id);
        return { DATABASE_URL: "postgres://secret" };
      },
    },
    models: {
      assertAllowed: () => {
        if (refuse) throw Object.assign(new Error("not allowed"), { code: "model_not_allowed" });
      },
    },
  });
}

beforeEach(() => {
  env = createGithubEnv();
  sent = [];
  asked = [];
  opened = [];
  checks = [];
  capable = true;
  knowsLimits = true;
  askedLimits = [];
});
afterEach(() => env.close());

const input = { text: "Build it", attachments: [] };
const starts = () => sent.filter((c) => c.name === "session.start");

describe("starting a session on a connection", () => {
  it("gives the runner the key read for this start, with the session's model checked", async () => {
    const session = env.addSession({
      status: "starting",
      provider: "claude",
      model: "claude-x",
      connectionId: "con_1",
    });
    await launcherWith().launch(session.id, {
      workspace: { mode: "existing", path: env.dir },
      input,
    });
    expect(asked).toEqual([{ connectionId: "con_1", model: "claude-x" }]);
    expect(starts()[0]).toMatchObject({
      options: { apiConnection: { connectionId: "con_1", key: TEST_KEY } },
    });
  });

  it("gives environment secrets to a session on this computer, and never to another one", async () => {
    const start = async (remote: boolean) => {
      const session = env.addSession({ status: "starting", provider: "claude", model: "claude-x" });
      await launcherWith(false, remote)
        .launch(session.id, { workspace: { mode: "existing", path: env.dir }, input })
        .catch(() => {});
      return session.id;
    };
    const here = await start(false);
    expect(starts()[0]).toMatchObject({ options: { env: { DATABASE_URL: "postgres://secret" } } });
    sent = [];
    await start(true);
    expect(opened).toEqual([here]);
    expect(JSON.stringify(sent)).not.toContain("postgres://secret");
  });

  it.each([true, false])(
    "sends the models' limits only to a runner that knows them: %s",
    async (knows) => {
      knowsLimits = knows;
      const session = env.addSession({
        status: "starting",
        provider: "opencode",
        model: "m-1",
        connectionId: "con_1",
      });
      await launcherWith().launch(session.id, {
        workspace: { mode: "existing", path: env.dir },
        input,
      });
      expect(askedLimits).toEqual([knows]);
    },
  );

  it("runs its model's tool-call check beside the first start, without waiting for it", async () => {
    const session = env.addSession({
      status: "starting",
      provider: "claude",
      model: "claude-x",
      connectionId: "con_1",
    });
    await launcherWith().launch(session.id, {
      workspace: { mode: "existing", path: env.dir },
      input,
    });
    expect(checks).toEqual([
      { connectionId: "con_1", model: "claude-x", sessionId: session.id, role: session.role },
    ]);
    // The check hasn't ended, and the session opened all the same.
    expect(starts()).toHaveLength(1);
    expect(env.repo.get(session.id).status).toBe("running");
    // A resume doesn't check again.
    await launcherWith().resume(env.repo.get(session.id), input);
    expect(checks).toHaveLength(1);
  });

  it("never sends one to a runner too old to open it, which would use the CLI's own sign-in", async () => {
    capable = false;
    const session = env.addSession({
      status: "starting",
      provider: "claude",
      model: "claude-x",
      connectionId: "con_1",
    });
    await launcherWith().launch(session.id, {
      workspace: { mode: "existing", path: env.dir },
      input,
    });
    expect(starts()).toEqual([]);
    expect(asked).toEqual([]);
    expect(env.repo.get(session.id).status).toBe("failed");
    // Its resume is refused the same way.
    await expect(launcherWith().resume(env.repo.get(session.id), input)).rejects.toMatchObject({
      code: "connection_runner_outdated",
    });
    expect(starts()).toEqual([]);
  });
});

describe("sessions made from a session on a connection", () => {
  const project = { id: "p1", path: "/repo", defaultBranch: "main" } as Project;
  const claude = { id: "claude", displayName: "Claude Code" } as ProviderInfo;
  const codex = { id: "codex", displayName: "Codex" } as ProviderInfo;
  const source: Session = {
    ...sampleSession,
    provider: "claude",
    model: "claude-x",
    effort: null,
    connectionId: "con_1",
  };

  it("a fork continues the conversation on the same connection", () => {
    const fork = forkPlan(source, project, { checkpoint: null, resumeToken: "t-1" }, {});
    expect(fork.session).toMatchObject({ connectionId: "con_1", model: "claude-x" });
  });

  it("a handoff or review runs on the picked CLI's own sign-in, with that CLI's default model", () => {
    const handoff = (target: ProviderInfo) =>
      handoffPlan(source, project, target, null, "brief", {
        provider: target.id,
      } as HandoffSessionRequest).session;
    // Even the same CLI: its dialog offers CLIs by their sign-in, not the source's key.
    expect(handoff(claude)).toMatchObject({ connectionId: null, model: null, effort: null });
    expect(handoff(codex)).toMatchObject({ connectionId: null, model: null, effort: null });
    const review = (target: ProviderInfo) =>
      reviewPlan(source, project, target, null, "brief", {
        provider: target.id,
      } as ReviewSessionRequest).session;
    expect(review(claude)).toMatchObject({ connectionId: null, model: null });
    expect(review(codex)).toMatchObject({ connectionId: null, model: null });
  });
});

describe("a session on a connection under a model profile", () => {
  it("makes no call to a model the profile refuses, not even its tool-call check", async () => {
    const session = env.addSession({
      status: "starting",
      provider: "claude",
      model: "claude-x",
      connectionId: "con_1",
    });
    await launcherWith(true).launch(session.id, {
      workspace: { mode: "existing", path: env.dir },
      input,
    });
    expect(checks).toEqual([]);
    expect(starts()).toEqual([]);
    expect(asked).toEqual([]);
    expect(env.repo.get(session.id).status).toBe("failed");
  });
});
