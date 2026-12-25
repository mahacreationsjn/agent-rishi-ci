import { readFileSync } from "node:fs";
import { agentEventToNewEvent, type InboxItem, type Session } from "@agent-rishi/contracts";
import { and, eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { items } from "../../db/schema";
import { usageLedger } from "../../db/schema-usage";
import type { EventStore } from "../../events/store";
import { type ArtifactService, sharedArtifactNotice } from "../artifacts";
import type { InboxService } from "../inbox-service";
import type { NoticeDraft } from "../orchestration/notices";
import type { WorkspaceFs } from "../workspace-fs/workspace-fs";
import type { StoredVideoJob } from "./jobs";

interface DeliveryDeps {
  db: Db;
  store: EventStore;
  artifacts: ArtifactService;
  inbox: InboxService;
  session: (id: string) => Session | undefined;
  workspace: (session: Session) => WorkspaceFs;
  wake: (draft: NoticeDraft) => void;
}

export function videoDelivery(deps: DeliveryDeps) {
  const artifactName = (job: StoredVideoJob) => `${job.jobId}.mp4`;
  return {
    stage(job: StoredVideoJob, bytes: Buffer) {
      deps.artifacts.saveForJob(
        {
          bytes,
          kind: "file",
          name: artifactName(job),
          mediaType: "video/mp4",
          sessionId: job.sessionId,
          projectId: job.projectId,
        },
        job.jobId,
      );
    },
    staged(job: StoredVideoJob) {
      return deps.artifacts.find(job.jobId)?.sessionId === job.sessionId;
    },
    recordUsage(job: StoredVideoJob) {
      const session = deps.session(job.sessionId);
      if (session) recordUsage(deps, job, session);
    },
    async deliver(job: StoredVideoJob) {
      const artifact = deps.artifacts.get(job.jobId);
      const session = deps.session(job.sessionId);
      if (!session || !job.relativePath) throw new Error("The video workspace is unavailable.");
      recordUsage(deps, job, session);
      const workspace = deps.workspace(session);
      const bytes = readFileSync(deps.artifacts.realFilePath(artifact));
      const previous = await workspace
        .readFile(job.relativePath, bytes.length)
        .catch((error: { code?: string }) => {
          if (error.code === "not_found") return undefined;
          throw error;
        });
      if (!previous) {
        await workspace.writeFile(job.relativePath, bytes, { createDirs: true });
      } else if (!previous.bytes.equals(bytes)) {
        throw new Error("The generated video path is occupied.");
      }

      if (job.turn) {
        const itemId = `video-${job.jobId}`;
        const shown = deps.db
          .select({ id: items.id })
          .from(items)
          .where(and(eq(items.sessionId, job.sessionId), eq(items.id, itemId)))
          .get();
        if (!shown)
          deps.store.append([
            agentEventToNewEvent(job.sessionId, {
              type: "item.completed",
              ...job.turn,
              item: sharedArtifactNotice(artifact, `Video ready · ${job.relativePath}`, itemId),
            }),
          ]);
      }
    },
    completed(job: StoredVideoJob) {
      const session = deps.session(job.sessionId);
      if (job.wakeWhenDone && (session?.role === "pm" || session?.role === "orchestrator")) {
        deps.wake({
          id: `video-wake-${job.jobId}`,
          type: "reminder",
          target: session.role,
          projectId: session.role === "pm" ? session.projectId : null,
          sessionId: session.id,
          title: "Video ready",
          data: {
            note: `Video job ${job.jobId} is ready at ${job.relativePath}.`,
            requestedBy: session.id,
          },
        });
      }
    },
    notify(job: StoredVideoJob, reason: string) {
      const id = `video-attention-${job.jobId}`;
      if (deps.inbox.find(id)) return;
      const now = new Date().toISOString();
      const item: InboxItem = {
        id,
        kind: "message",
        status: "open",
        priority: "high",
        notify: "needs_you",
        title: "Video generation needs attention",
        body: `${reason} Job ${job.jobId}.`,
        projectId: job.projectId,
        sessionId: job.sessionId,
        threadId: job.turn?.threadId ?? null,
        itemId: null,
        requestId: null,
        issue: null,
        pr: null,
        automationRunId: null,
        createdAt: now,
        updatedAt: now,
        resolvedAt: null,
        resolution: null,
      };
      deps.store.append([{ type: "inbox.created", sessionId: job.sessionId, payload: { item } }]);
    },
  };
}

function recordUsage(deps: DeliveryDeps, job: StoredVideoJob, session: Session) {
  if (
    !job.connection ||
    !job.model ||
    !job.submittedAt ||
    (job.outputTokens === undefined && job.costUsd === undefined)
  )
    return;
  const known = deps.db
    .select({ id: usageLedger.turnId })
    .from(usageLedger)
    .where(and(eq(usageLedger.sessionId, session.id), eq(usageLedger.turnId, `video:${job.jobId}`)))
    .get();
  if (known) return;
  deps.store.append([
    {
      type: "usage.video.recorded",
      sessionId: session.id,
      payload: {
        jobId: job.jobId,
        threadId: job.turn?.threadId ?? session.rootThreadId ?? session.id,
        connection: job.connection,
        model: job.model,
        submittedAt: job.submittedAt,
        outputTokens: job.outputTokens,
        costUsd: job.costUsd,
      },
    },
  ]);
}
