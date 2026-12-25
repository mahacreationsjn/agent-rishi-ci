import { AGENT_ALLOW_LIST_NOTICE, type SessionOptions } from "@agent-rishi/contracts";
import { openCodeSessionConnection } from "../connection-launch";
import { type OpenCodeClient, seg } from "./client";
import { openCodeConfig } from "./config";
import type { SessionNotices } from "./items";
import { readProjectConfig } from "./project-config";
import { openCodeProjectNotice } from "./project-notice";
import type { OcPermissionRule } from "./protocol";
import { OpenCodeServer } from "./server";
import type { OpenCodeSessionConfig } from "./session-config";

/**
 * The project's own config that the worktree lacks (git doesn't track it there), #643, with what
 * the user should know about it and about what OpenCode loads in the worktree.
 */
export function projectSettings(
  { projectDir, cwd }: SessionOptions,
  notices: SessionNotices,
): Record<string, unknown> | undefined {
  const project = projectDir ? readProjectConfig(projectDir, { skipIn: cwd }) : undefined;
  for (const message of project?.warnings ?? []) notices.add("project_config_skipped", message);
  const loaded = openCodeProjectNotice(cwd);
  if (loaded) notices.add(AGENT_ALLOW_LIST_NOTICE, loaded);
  return project?.config;
}

/** Start the session's own server with Agent Rishi's config over the project's. */
export function startSessionServer(
  config: OpenCodeSessionConfig,
  opts: SessionOptions,
  from: { proxyUrl: string | undefined; projectConfig: Record<string, unknown> | undefined },
): Promise<OpenCodeServer> {
  const { pluginDir, startTimeoutMs } = config;
  return OpenCodeServer.start(config.executable, {
    cwd: opts.cwd,
    ...(opts.env ? { env: opts.env } : {}),
    config: {
      ...openCodeConfig({ mcpServers: opts.mcpServers, ...(pluginDir ? { pluginDir } : {}) }),
      ...openCodeSessionConnection(opts, from.proxyUrl),
    },
    ...(from.projectConfig ? { projectConfig: from.projectConfig } : {}),
    ...(startTimeoutMs ? { startTimeoutMs } : {}),
  });
}

/**
 * Gives Agent Rishi's rules to OpenCode's session and to its subagents' sessions, which keep the
 * ones they were made with. One round at a time, each with the rules of that moment: otherwise an
 * earlier round could arrive last and put a higher level's rules back.
 */
export class SessionRules {
  private last: Promise<void> = Promise.resolve();

  constructor(
    private readonly client: () => OpenCodeClient | undefined,
    private readonly rules: () => OcPermissionRule[],
  ) {}

  /** To the session `root` and the `children` it has by then. Rejects when `root` didn't take them. */
  send(root: () => string | undefined, children: () => readonly string[]): Promise<void> {
    return this.next(async () => {
      const id = root();
      if (!id) return;
      await this.client()?.patch(pathOf(id), { permissions: this.rules() });
      await Promise.all(children().map((child) => this.toChild(child)));
    });
  }

  sendTo(child: string): Promise<void> {
    return this.next(() => this.toChild(child));
  }

  private next(round: () => Promise<void>): Promise<void> {
    const done = this.last.then(round);
    this.last = done.catch(() => undefined);
    return done;
  }

  /** A child that doesn't take the rules is stopped: it would work under its old ones. */
  private async toChild(child: string): Promise<void> {
    const client = this.client();
    try {
      await client?.patch(pathOf(child), { permissions: this.rules() });
    } catch {
      await client?.post(`${pathOf(child)}/interrupt`).catch(() => undefined);
    }
  }
}

const pathOf = (id: string) => `/api/session/${seg(id)}`;
