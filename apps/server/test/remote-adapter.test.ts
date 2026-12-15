import { describe, expect, it } from "vitest";
import { remoteRunnerHome, runnerLinkArgs } from "../src/execution/remote-adapter";

const project = (id: string, slug: string, workspaceRootOverride?: string) => ({
  id,
  slug,
  execution: { backend: "wsl" as const, targetId: "wsl-1", workspaceRootOverride },
});
const target = { id: "wsl-1", workspaceRoot: "/srv/workspaces/" };

describe("where a project's runner lives on a WSL or SSH target", () => {
  it("is a folder of its own under the target's workspace root", () => {
    expect(remoteRunnerHome(target, project("aaaa1111-2", "alpha"))).toBe(
      "/srv/workspaces/alpha--aaaa1111/.runner-wsl-1",
    );
    expect(remoteRunnerHome(target, project("bbbb2222-3", "beta"))).toBe(
      "/srv/workspaces/beta--bbbb2222/.runner-wsl-1",
    );
  });

  it("is under the project's own workspace root when it has one", () => {
    expect(remoteRunnerHome(target, project("aaaa1111-2", "alpha", "~/own"))).toBe(
      "~/own/alpha--aaaa1111/.runner-wsl-1",
    );
  });

  it("can't leave the workspace root or carry shell text", () => {
    for (const root of ["/srv/../etc", "/srv/$(id)", "/srv/a b", "/srv/x;id"]) {
      expect(() => remoteRunnerHome(target, project("aaaa1111", "alpha", root))).toThrow();
      expect(() => runnerLinkArgs("ssh", root, false)).toThrow();
    }
  });
});
