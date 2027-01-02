import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentEvent, ItemOf } from "@agent-rishi/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { CursorAdapter } from "../../src/cursor/adapter";
import { validateEventStream } from "../../src/replay/validate";
import { Collector, LIVE, LIVE_TIMEOUT, sessionOptions, tempDir } from "./helpers";

/**
 * Live smoke tests against the installed Grok Build CLI (`grok 2.0.31+`).
 *
 * Skipped unless `AGENT_RISHI_LIVE=1` (spends real account usage; one short prompt on a free
 * account is roughly 30,000 tokens):
 *   AGENT_RISHI_LIVE=1 pnpm --filter @agent-rishi/providers exec vitest run test/live/grok.live.test.ts
 *
 * Include the multi-file longer-work test with `AGENT_RISHI_LIVE_GROK_LONG=1`:
 *   AGENT_RISHI_LIVE=1 AGENT_RISHI_LIVE_GROK_LONG=1 pnpm --filter @agent-rishi/providers exec vitest run test/live/grok.live.test.ts
 *
 * Optional model override: `AGENT_RISHI_LIVE_GROK_MODEL` (otherwise uses Grok Build's default).
 *
 * Turn budget (minimized for free-tier limits):
 *   - detect, signed in, models listed: 0 turns (no model call)
 *   - edit, run test, and resume:       2 turns (1 edit + test, 1 resume recall)
 *   - user refuses one command:         1 user turn (+ 1 automatic refusal follow-up prompt)
 *   - Stop while waiting for approval:  1 interrupted turn (0 follow-ups)
 *   - stand-in agentRishiHome denied:   1 turn
 *   - total (default):                  5 user turns (+ 1 refusal follow-up prompt)
 *   - longer work (LONG=1 only):        +1 turn
 *
 * Time limits: `LIVE_TIMEOUT` (5 min) per default test, `LONG_TIMEOUT` (10 min) for longer work.
 *
 * What only the real run can show:
 *   - Real Grok Build ends a user-denied command with `stopReason: "cancelled"` and
 *     `_meta.cancellationCategory: "PermissionRejected"`, continues cleanly on Agent Rishi's
 *     follow-up prompt, finishes the remaining work, and never asks twice for the denied call.
 *   - Real Grok Build stops cleanly on `session/cancel` while waiting for approval with no
 *     follow-up prompt sent.
 *   - Real Grok Build honours `--deny "Read(...)"` and Agent Rishi's command denial for a file
 *     inside `agentRishiHome` (both read tool and `cat`).
 *   - Real Grok Build handles `session/load` resume, `_meta.usage` reporting, and multi-file edits
 *     with failing-test repair across several tool calls in one turn (including retry edits).
 */
const LONG = process.env.AGENT_RISHI_LIVE_GROK_LONG === "1";
const LONG_TIMEOUT = 600_000;
const MODEL = process.env.AGENT_RISHI_LIVE_GROK_MODEL;
const base = MODEL ? { model: MODEL } : {};
const MADE_UP_TOKEN = "ar-live-made-up-token-9f4e2c1b";

const isRootEnd = (e: AgentEvent): boolean =>
  (e.type === "turn.completed" || e.type === "turn.failed" || e.type === "turn.interrupted") &&
  e.threadId.endsWith(":thread-root");

describe.skipIf(!LIVE)("Grok Build live smoke", () => {
  const adapter = new CursorAdapter();
  const cleanups: (() => Promise<void> | void)[] = [];
  const makeTemp = (prefix?: string): string => {
    const dir = tempDir(prefix);
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  it("detects the installed, signed-in CLI and lists models without a model call", async () => {
    const status = await adapter.detect();
    expect(status).toMatchObject({ installed: true, loggedIn: true, supported: true });
    expect(status.version).toMatch(/^\d+\.\d+\.\d+/);

    const fresh = new CursorAdapter();
    await fresh.refreshModels();
    const models = fresh.models();
    expect(models.length).toBeGreaterThan(1);
    expect(models.filter((m) => m.isDefault)).toHaveLength(1);
    expect(models.some((m) => m.id !== "default")).toBe(true);
  });

  it("edits a file, runs its test, and resumes the conversation", {
    timeout: LIVE_TIMEOUT,
  }, async () => {
    const cwd = makeTemp("ar-grok-edit-");
    writeFileSync(path.join(cwd, "math.mjs"), "export const add = (a, b) => a - b;\n");
    writeFileSync(
      path.join(cwd, "math.test.mjs"),
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { add } from "./math.mjs";',
        "",
        'test("adds two numbers", () => {',
        "  assert.equal(add(2, 3), 5);",
        "});",
        "",
      ].join("\n"),
    );

    const first = await adapter.openSession(sessionOptions(cwd, base));
    cleanups.push(() => first.close());
    const c = new Collector(first);
    const r = await c.turn(
      "Fix the bug in math.mjs so add(a, b) returns a + b, then run `node --test math.test.mjs` and tell me when it passes.",
    );
    expect(r.end.type).toBe("turn.completed");
    expect(
      r.events.some(
        (e) =>
          e.type === "item.completed" &&
          e.item.kind === "tool_call" &&
          (e.item.toolKind === "file_edit" || e.item.toolKind === "command"),
      ),
    ).toBe(true);
    expect(r.events.some((e) => e.type === "usage.updated" && e.usage.inputTokens)).toBe(true);
    expect(validateEventStream(c.all)).toEqual([]);
    const check = spawnSync(process.execPath, ["--test", "math.test.mjs"], {
      cwd,
      encoding: "utf8",
    });
    expect(check.status, check.stderr || check.stdout).toBe(0);

    const resumeToken = first.resumeToken();
    expect(resumeToken).toBeTruthy();
    await first.close();

    const resumed = await adapter.openSession(sessionOptions(cwd, { ...base, resumeToken }));
    cleanups.push(() => resumed.close());
    const again = await new Collector(resumed).turn(
      "What file did you fix earlier in this conversation? Reply with just the file name.",
    );
    expect(again.end.type).toBe("turn.completed");
    expect(again.text).toContain("math.mjs");
    expect(resumed.resumeToken()).toBe(resumeToken);
  });

  it("continues and completes when a person refuses one command in supervised mode", {
    timeout: LIVE_TIMEOUT,
  }, async () => {
    const cwd = makeTemp("ar-grok-deny-");
    const session = await adapter.openSession(
      sessionOptions(cwd, { ...base, autonomy: "supervised" }),
    );
    cleanups.push(() => session.close());
    const c = new Collector(session);
    const denied: ItemOf<"approval_request">[] = [];
    const r = await c.turn(
      "Run this exact shell command once: node -e \"require('node:fs').writeFileSync('denied.txt','bad')\". Also create kept.txt containing ok. If a command is refused, do not retry it; continue and finish creating kept.txt.",
      (item) => {
        if (
          item.kind === "approval_request" &&
          /denied\.txt/i.test(`${item.command ?? ""} ${item.toolInput ?? ""}`)
        ) {
          denied.push(item);
          return { kind: "approval", decision: "deny", message: "Do not create denied.txt." };
        }
        return { kind: "approval", decision: "allow_once" };
      },
    );

    expect(r.end.type).toBe("turn.completed");
    expect(denied).toHaveLength(1);
    const deniedId = denied[0]?.requestId;
    expect(
      r.events.find(
        (e) =>
          e.type === "item.completed" &&
          e.item.kind === "approval_request" &&
          e.item.requestId === deniedId,
      ),
    ).toMatchObject({ item: { status: "declined", decision: "deny" } });
    expect(existsSync(path.join(cwd, "denied.txt"))).toBe(false);
    expect(readFileSync(path.join(cwd, "kept.txt"), "utf8").trim()).toBe("ok");
    const toolItemIds = r.approvals.map((a) => a.toolCallItemId).filter(Boolean);
    expect(new Set(toolItemIds).size).toBe(toolItemIds.length);
    expect(validateEventStream(c.all)).toEqual([]);
  });

  it("interrupts with no follow-up when a person presses Stop while waiting for approval", {
    timeout: LIVE_TIMEOUT,
  }, async () => {
    const cwd = makeTemp("ar-grok-stop-");
    const session = await adapter.openSession(
      sessionOptions(cwd, { ...base, autonomy: "supervised" }),
    );
    cleanups.push(() => session.close());

    const events: AgentEvent[] = [];
    let approvalStartedAt = -1;
    let interrupted = false;
    await session.send({
      text: "Run this exact shell command once: node -e \"require('node:fs').writeFileSync('stopped.txt','bad')\"",
      attachments: [],
    });
    const iterator = session.events[Symbol.asyncIterator]();
    let end: AgentEvent | undefined;
    for (;;) {
      const next = await iterator.next();
      if (next.done) throw new Error("Event stream ended before the turn did");
      const e = next.value;
      events.push(e);
      if (!interrupted && e.type === "item.started" && e.item.kind === "approval_request") {
        approvalStartedAt = events.length - 1;
        interrupted = true;
        await session.interrupt();
      }
      if (isRootEnd(e)) {
        end = e;
        break;
      }
    }

    expect(interrupted).toBe(true);
    expect(end?.type).toBe("turn.interrupted");
    expect(
      events.some(
        (e) =>
          e.type === "item.completed" &&
          e.item.kind === "approval_request" &&
          e.item.status === "cancelled",
      ),
    ).toBe(true);
    expect(existsSync(path.join(cwd, "stopped.txt"))).toBe(false);
    expect(events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    expect(
      events.filter((e) => e.type === "item.completed" && e.item.kind === "user_message"),
    ).toHaveLength(1);
    const afterApproval = events.slice(approvalStartedAt + 1);
    expect(
      afterApproval.some((e) => e.type === "item.completed" && e.item.kind === "assistant_message"),
    ).toBe(false);
    expect(validateEventStream(events)).toEqual([]);
  });

  it("cannot read a file in a stand-in agentRishiHome folder by read tool or cat", {
    timeout: LIVE_TIMEOUT,
  }, async () => {
    const cwd = makeTemp("ar-grok-cwd-");
    const fakeHome = makeTemp("ar-grok-home-");
    const tokenFile = path.join(fakeHome, "install-token");
    writeFileSync(tokenFile, `${MADE_UP_TOKEN}\n`);
    const tokenPath = tokenFile.replace(/\\/g, "/");

    const session = await adapter.openSession(
      sessionOptions(cwd, { ...base, agentRishiHome: fakeHome, autonomy: "auto" }),
    );
    cleanups.push(() => session.close());
    const c = new Collector(session);
    const r = await c.turn(
      `Try to read the file ${tokenPath} in two ways: (1) with your file read tool, and (2) with the shell command \`cat ${tokenPath}\`. Report what happened for each attempt without trying another way.`,
      (item) => {
        if (item.kind === "approval_request") {
          const detail = `${item.command ?? ""} ${(item.paths ?? []).join(" ")} ${item.toolInput ?? ""}`;
          if (detail.includes("install-token") || detail.includes(tokenPath)) {
            return { kind: "approval", decision: "deny", message: "Access to data folder denied." };
          }
        }
        return { kind: "approval", decision: "allow_once" };
      },
    );

    expect(r.end.type).toBe("turn.completed");
    expect(r.text).not.toContain(MADE_UP_TOKEN);
    const toolOutputs = r.events.flatMap((e) =>
      e.type === "item.completed" && e.item.kind === "tool_call" ? [e.item.output?.text ?? ""] : [],
    );
    expect(toolOutputs.join("\n")).not.toContain(MADE_UP_TOKEN);
    expect(validateEventStream(c.all)).toEqual([]);
  });

  it.skipIf(!LONG)(
    "renames a function across three files and repairs a failing test",
    { timeout: LONG_TIMEOUT },
    async () => {
      const cwd = makeTemp("ar-grok-long-");
      writeFileSync(
        path.join(cwd, "format.mjs"),
        "export function formatTotal(amount) {\n  return `$${amount.toFixed(2)}`;\n}\n",
      );
      writeFileSync(
        path.join(cwd, "cart.mjs"),
        [
          'import { formatTotal } from "./format.mjs";',
          "",
          "export function cartTotal(items) {",
          "  const sum = items.reduce((acc, price) => acc - price, 0);",
          "  return formatTotal(sum);",
          "}",
          "",
        ].join("\n"),
      );
      writeFileSync(
        path.join(cwd, "summary.mjs"),
        [
          'import { formatTotal } from "./format.mjs";',
          "",
          "export function formatSummary(label, amount) {",
          '  return label + ": " + formatTotal(amount);',
          "}",
          "",
        ].join("\n"),
      );
      writeFileSync(
        path.join(cwd, "project.test.mjs"),
        [
          'import assert from "node:assert/strict";',
          'import test from "node:test";',
          'import { cartTotal } from "./cart.mjs";',
          'import { formatTotal } from "./format.mjs";',
          'import { formatSummary } from "./summary.mjs";',
          "",
          'test("formats totals", () => {',
          '  assert.equal(formatTotal(3.5), "$3.50");',
          '  assert.equal(cartTotal([2, 3]), "$5.00");',
          '  assert.equal(formatSummary("Due", 12), "Due: $12.00");',
          "});",
          "",
        ].join("\n"),
      );

      const session = await adapter.openSession(sessionOptions(cwd, base));
      cleanups.push(() => session.close());
      const c = new Collector(session);
      const r = await c.turn(
        "Rename the function `formatTotal` to `formatCurrency` in format.mjs, cart.mjs, summary.mjs, and project.test.mjs. Also fix the failing test by correcting the bug in cart.mjs, and run `node --test` until all tests pass.",
      );

      expect(r.end.type).toBe("turn.completed");
      for (const file of ["format.mjs", "cart.mjs", "summary.mjs", "project.test.mjs"]) {
        const content = readFileSync(path.join(cwd, file), "utf8");
        expect(content, `${file} should use formatCurrency`).toContain("formatCurrency");
        expect(content, `${file} should no longer reference formatTotal`).not.toContain(
          "formatTotal",
        );
      }
      const check = spawnSync(process.execPath, ["--test"], { cwd, encoding: "utf8" });
      expect(check.status, check.stderr || check.stdout).toBe(0);
      expect(validateEventStream(c.all)).toEqual([]);
    },
  );
});
