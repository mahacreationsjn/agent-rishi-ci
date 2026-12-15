import { describe, expect, it } from "vitest";
import { Project, RunnerCommand, SessionOptions, UpdateProjectRequest } from "../src";
import { sampleProject } from "./fixtures";

describe("the OS sandbox for agents, per project", () => {
  it("is off by default, so projects written before the setting existed stay as they were", () => {
    const { sandboxAgents: _s, ...rest } = sampleProject;
    expect(Project.parse(rest).sandboxAgents).toBe(false);
    expect(UpdateProjectRequest.parse({ sandboxAgents: true })).toEqual({ sandboxAgents: true });
  });

  it("reaches the runner with everything that runs the project's code", () => {
    const sandbox = { hide: ["/srv/other"] };
    const base = { sessionId: "s1", cwd: "/r" };
    expect(
      SessionOptions.parse({ ...base, role: "agent", autonomy: "auto", sandbox }).sandbox,
    ).toEqual(sandbox);
    for (const command of [
      { name: "check.run", ...base, command: "x", timeoutMs: 1000, sandbox },
      { name: "workspace.prepare", ...base, repoPath: "/r", strategy: "repo_root", sandbox },
    ]) {
      expect(RunnerCommand.parse(command)).toMatchObject({ sandbox });
    }
  });
});
