import { describe, expect, it } from "vitest";
import type { ProcessRow } from "../src/process/inside";
import { orphansIn } from "../src/process/orphans";
import { endProcessesInside } from "../src/process/worktree-processes";
import { setPlatform } from "./helpers";

const wt = "/home/me/.agent-rishi/wt/demo/abcd1234";
const MADE = 1_000_000;
const row = (pid: number, ppid: number, extra: Partial<ProcessRow> = {}): ProcessRow => ({
  pid,
  ppid,
  exe: "/usr/bin/node",
  commandLine: "node server.js",
  cwd: wt,
  startedAt: MADE + 5_000,
  ...extra,
});

describe("what an agent left in its worktree before it stopped, on Linux and macOS", () => {
  const rows = [
    row(700, 1, { exe: "/usr/lib/systemd/systemd", cwd: "/" }),
    row(10, 1),
    row(11, 700),
    row(12, 1, { cwd: "/", exe: `${wt}/bin/tool` }),
    // Not the agent's: it only names a file there, or was there before the folder was.
    row(20, 1, { cwd: "/home/me", commandLine: `less ${wt}/log.txt` }),
    row(21, 1, { startedAt: MADE - 60_000 }),
    // A person's login whose parent can't be seen, and a shell from outside the container.
    row(22, 4321, { exe: "/bin/bash", commandLine: "-bash" }),
    row(23, 0, { exe: "/bin/bash", commandLine: "bash" }),
  ];

  it("is known by its folder and by who adopted it", () => {
    expect([...orphansIn(wt, rows, MADE)]).toEqual([10, 11, 12]);
  });

  it("is ended with the session, but not a person's tmux", async () => {
    const back = setPlatform("linux");
    const killed: number[] = [];
    const end = (orphans: boolean) =>
      endProcessesInside(wt, {
        home: "/home/me/.agent-rishi",
        orphans,
        table: async () => [...rows, row(30, 1, { exe: "/usr/bin/tmux", commandLine: "tmux" })],
        kill: async (pid) => void killed.push(pid),
      });
    try {
      await end(false);
      expect(killed).toEqual([]);
      await end(true);
      // The folder isn't on this disk, so when it was made is unknown.
      expect(killed.sort()).toEqual([10, 11, 12, 21]);
    } finally {
      back();
    }
  });
});
