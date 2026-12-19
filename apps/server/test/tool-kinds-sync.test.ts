import { Settings, type ToolKindRule, toolKindsDigest } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { RunnerCommandError } from "../src/runner/client";
import type { RunnerPort } from "../src/services/runner-port";
import { ToolKindsSync } from "../src/services/sessions/tool-kinds-sync";

/** The owner's tool kinds on the runners (`docs/foundation.md` §7, F9a). */

const MAIL: ToolKindRule = { server: "mail", tool: "send_email", kind: "outbound-message" };

/** A runner that keeps tool kinds (or is too old to) and refuses work sent with other ones. */
function runner(opts: { keeps?: boolean; connected?: boolean } = {}) {
  let held = toolKindsDigest([]);
  const sent: string[] = [];
  const port = {
    isConnected: () => opts.connected ?? true,
    toolKinds: () => opts.keeps ?? true,
    request: async (command: { name: string; rules?: ToolKindRule[] }) => {
      sent.push(command.name);
      if (command.name === "runner.toolKinds") held = toolKindsDigest(command.rules ?? []);
      return {};
    },
  } as unknown as RunnerPort;
  /** Work as the runner takes it: refused when sent with other rules than it holds. */
  const work = async (digest: string | undefined) => {
    sent.push(`work ${digest === undefined ? "-" : digest === held ? "current" : "stale"}`);
    if (digest !== undefined && digest !== held) {
      throw new RunnerCommandError("tool_kinds_stale", "stale");
    }
    return "done";
  };
  return { port, work, sent };
}

function sync(rules: ToolKindRule[] | (() => ToolKindRule[]), runners: RunnerPort[] = []) {
  const current = typeof rules === "function" ? rules : () => rules;
  return new ToolKindsSync({
    settings: () => Settings.parse({ policy: { toolKinds: current() } }),
    runners: () => runners,
  });
}

describe("tool kinds on a runner that isn't connected", () => {
  it("waits for it, then refuses it when it turns out too old", async () => {
    let connected = false;
    const r = runner({ keeps: false });
    const port = {
      ...r.port,
      isConnected: () => connected,
      waitForConnection: async () => {
        connected = true;
        return true;
      },
    } as unknown as RunnerPort;
    await expect(sync([MAIL]).run(port, r.work)).rejects.toMatchObject({
      code: "tool_kinds_unsupported",
    });
    expect(r.sent).toEqual([]);
    const gone = { ...r.port, isConnected: () => false, waitForConnection: async () => false };
    await expect(sync([MAIL]).run(gone as unknown as RunnerPort, r.work)).rejects.toMatchObject({
      code: "runner_unavailable",
    });
    expect(r.sent).toEqual([]);
  });
});

describe("tool kinds on the runners", () => {
  it("sends a runner that lacks the current rules them first, then the work again", async () => {
    const r = runner();
    expect(await sync([MAIL]).run(r.port, r.work)).toBe("done");
    expect(r.sent).toEqual(["work stale", "runner.toolKinds", "work current"]);
    // Once it has them, work goes straight through.
    expect(await sync([MAIL]).run(r.port, r.work)).toBe("done");
    expect(r.sent.slice(3)).toEqual(["work current"]);
  });

  it("never puts older rules back when they change while work is refused", async () => {
    const r = runner();
    let rules: ToolKindRule[] = [MAIL];
    const s = sync(() => rules);
    const work = async (digest: string | undefined) => {
      // The owner changes the rules while the runner refuses this work.
      if (rules.length === 1) rules = [MAIL, { ...MAIL, tool: "*" }];
      return r.work(digest);
    };
    expect(await s.run(r.port, work)).toBe("done");
    // The push sent the rules as they were then, and the work went again with them.
    expect(r.sent).toEqual(["work stale", "runner.toolKinds", "work current"]);
    expect(await s.run(r.port, r.work)).toBe("done");
    expect(r.sent.at(-1)).toBe("work current");
  });

  it("gives a runner too old to keep them no work while any are declared", async () => {
    const old = runner({ keeps: false });
    await expect(sync([MAIL]).run(old.port, old.work)).rejects.toMatchObject({
      code: "tool_kinds_unsupported",
    });
    expect(old.sent).toEqual([]);
    expect(await sync([]).run(old.port, old.work)).toBe("done");
    expect(old.sent).toEqual(["work -"]);
  });

  it("sends a change to every connected runner that keeps them", async () => {
    const [a, b, old, away] = [
      runner(),
      runner(),
      runner({ keeps: false }),
      runner({ connected: false }),
    ];
    await sync([MAIL], [a.port, b.port, old.port, away.port]).changed();
    expect([a.sent, b.sent, old.sent, away.sent]).toEqual([
      ["runner.toolKinds"],
      ["runner.toolKinds"],
      [],
      [],
    ]);
  });
});
