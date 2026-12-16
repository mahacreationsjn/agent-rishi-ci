import { type MessageSender, rolledBackTurns, type Session } from "@agent-rishi/contracts";
import type { AgentRishiClient } from "../client";
import type { SessionFollowupsApi } from "../followups-api";
import { makeSession } from "./fixtures/helpers";
import { uid } from "./live";
import type { MockWorld } from "./world";

const delay = <T>(value: T, ms = 120): Promise<T> =>
  new Promise((resolve) => setTimeout(() => resolve(structuredClone(value)), ms));

const handoffBrief = (source: Session, note?: string) =>
  [
    `You are taking over a coding task from another Agent Rishi session, "${source.title ?? source.purpose}". You don't have its conversation: this brief is what it did.`,
    `## The task\n\n${source.purpose}`,
    "## Where it got to\n\nThe server writes this from the session's transcript.",
    note
      ? `## What to do next (from the user)\n\n${note}`
      : "## What to do next\n\nContinue the work where it left off.",
  ].join("\n\n");

/** What follows a session's work (§9): handing it off, reviewing it, sending findings, rolling back. */
export function mockFollowups(
  world: MockWorld,
  {
    running,
    runTurn,
  }: {
    running: ReadonlyMap<string, unknown>;
    runTurn: (sessionId: string, text: string, from?: MessageSender) => void;
  },
): Pick<AgentRishiClient, "handoffSession" | "reviewSession"> & SessionFollowupsApi {
  const sessionOf = (id: string): Session => {
    const session = world.snapshot.sessions.find((s) => s.id === id);
    if (!session) throw new Error("Session not found");
    return session;
  };
  return {
    async handoffSession(sessionId, req) {
      const source = world.snapshot.sessions.find((s) => s.id === sessionId);
      if (!source) throw new Error("Session not found");
      if (running.has(sessionId)) throw new Error("Wait for the running turn to finish");
      const target = world.snapshot.runner.providers.find((p) => p.id === req.provider);
      if (!target) throw new Error(`Provider ${req.provider} is not available`);
      const id = uid("s");
      const project = world.snapshot.projects.find((p) => p.id === source.projectId);
      const same = target.id === source.provider;
      const now = new Date().toISOString();
      const session = makeSession({
        ...source,
        id,
        provider: target.id,
        model: req.model ?? (same ? source.model : null),
        effort: req.effort ?? (same ? source.effort : null),
        title: req.title ?? `${source.title ?? source.purpose} (to ${target.displayName})`,
        status: "starting",
        startedBy: { kind: "user" },
        parentSessionId: null,
        pr: null,
        progress: null,
        result: null,
        resumeToken: null,
        archivedAt: null,
        worktreeRemovedAt: null,
        branch: `agent-rishi/${id.slice(2, 10)}`,
        worktreePath: `~/.agent-rishi/wt/${project?.slug ?? "project"}/${id.slice(2, 10)}`,
        forkedFrom: {
          sessionId,
          checkpoint: null,
          kind: "handoff",
          ...(req.turnId ? { turnId: req.turnId } : {}),
        },
        rootThreadId: `t-${id.slice(2)}`,
        createdAt: now,
        updatedAt: now,
        endedAt: null,
      });
      world.emitDomain({ type: "session.created", sessionId: null, payload: { session } });
      const brief = req.brief ?? handoffBrief(source, req.note);
      runTurn(id, brief, "agent-rishi");
      return delay({ sessionId: id }, 400);
    },
    async reviewSession(sessionId, req) {
      const source = world.snapshot.sessions.find((s) => s.id === sessionId);
      if (!source) throw new Error("Session not found");
      if (running.has(sessionId)) throw new Error("Wait for the running turn to finish");
      const target = world.snapshot.runner.providers.find((p) => p.id === req.provider);
      if (!target) throw new Error(`Provider ${req.provider} is not available`);
      if (!target.capabilities.readOnly) {
        throw new Error(`${target.displayName} cannot run sessions with read-only permissions`);
      }
      const id = uid("s");
      const project = world.snapshot.projects.find((p) => p.id === source.projectId);
      const same = target.id === source.provider;
      const now = new Date().toISOString();
      const session = makeSession({
        ...source,
        id,
        provider: target.id,
        model: req.model ?? (same ? source.model : null),
        effort: req.effort ?? (same ? source.effort : null),
        autonomy: "read_only",
        planMode: false,
        title: req.title ?? `Review: ${source.title ?? source.purpose}`,
        workKey: `review:${source.id}`,
        status: "starting",
        startedBy: { kind: "user" },
        parentSessionId: null,
        pr: null,
        progress: null,
        result: null,
        resumeToken: null,
        archivedAt: null,
        worktreeRemovedAt: null,
        branch: `agent-rishi/${id.slice(2, 10)}`,
        worktreePath: `~/.agent-rishi/wt/${project?.slug ?? "project"}/${id.slice(2, 10)}`,
        forkedFrom: { sessionId, checkpoint: null, kind: "review" },
        rootThreadId: `t-${id.slice(2)}`,
        createdAt: now,
        updatedAt: now,
        endedAt: null,
      });
      world.emitDomain({ type: "session.created", sessionId: null, payload: { session } });
      const brief = [
        `You are an independent reviewer. Review the changes another Agent Rishi session made, "${source.title ?? source.purpose}". This session is read-only.`,
        `## The task\n\n${source.purpose}`,
        req.focus ? `## What to focus on (from the user)\n\n${req.focus}` : "",
        "## Your review\n\nThe verdict (**Approve** or **Request changes**), then the findings, most severe first.",
      ]
        .filter(Boolean)
        .join("\n\n");
      runTurn(id, brief, "agent-rishi");
      return delay({ sessionId: id }, 400);
    },
    async previewHandoff(sessionId, req) {
      const turns = Object.keys(world.transcript(sessionId).turns).length;
      return delay({ brief: handoffBrief(sessionOf(sessionId), req.note), turns }, 400);
    },
    async sendReview(reviewId) {
      const reviewer = sessionOf(reviewId);
      const review = reviewer.result?.review;
      const sourceId = reviewer.forkedFrom?.sessionId;
      if (!reviewer.result || !review || !sourceId) throw new Error("No findings to send");
      if (review.sentAt) throw new Error("These findings were already sent");
      const result = {
        ...reviewer.result,
        review: { ...review, sentAt: new Date().toISOString() },
      };
      world.updateSession(reviewId, { result });
      const findings = review.findings.map((f, i) => `${i + 1}. ${f.path ?? ""} ${f.problem}`);
      runTurn(sourceId, `A reviewer asks for changes.\n\n${findings.join("\n")}`, "agent-rishi");
      return delay({ sourceId, status: "sent" as const });
    },
    async rollbackSession(sessionId, turnId) {
      const session = sessionOf(sessionId);
      if (running.has(sessionId)) throw new Error("Wait for the running turn to finish");
      const t = world.transcript(sessionId);
      const gone = rolledBackTurns(session);
      const line = (t.threads[t.rootThreadId ?? ""]?.turnIds ?? []).filter((id) => !gone.has(id));
      const at = line.indexOf(turnId);
      const turnIds = line.slice(at + 1);
      if (at < 0 || turnIds.length === 0) throw new Error("Nothing to roll back");
      const rollback = {
        at: new Date().toISOString(),
        turnId,
        turnNumber: at + 1,
        turnIds,
        resumeToken: session.resumeToken ?? "mock",
        checkpoint: null,
      };
      world.updateSession(sessionId, {
        status: "idle",
        endedAt: null,
        result: null,
        rollbacks: [...(session.rollbacks ?? []), rollback],
      });
      return delay({ turnNumber: at + 1, turns: turnIds.length, files: 2 }, 400);
    },
  };
}
