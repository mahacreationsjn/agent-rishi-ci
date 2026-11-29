import { type AutonomyLevel, routeList } from "@agent-rishi/contracts";
import { useQuery } from "@tanstack/react-query";
import { FolderX, MessageSquareDashed } from "lucide-react";
import { useEffect, useMemo } from "react";
import { EmptyState } from "@/components/common/bits";
import { Composer } from "@/components/composer/composer";
import { DraftOptions } from "@/components/composer/draft-options";
import { useProjectProviders } from "@/components/composer/model-picker/use-project-models";
import { ConflictCard } from "@/components/project/conflict-card";
import { NewSessionHeader } from "@/components/project/new-session-header";
import { useStartDraft } from "@/components/project/use-start-draft";
import { useClient } from "@/lib/api";
import { resolveDraftChoice } from "@/lib/new-session";
import { useProject, useProjectChecks, useSnapshot, useSnapshotData } from "@/lib/queries";
import { newSessionDraftKey, useComposerStore } from "@/stores/composer";
import { getNewSessionDraft, useNewSessionStore } from "@/stores/new-session";

/** No routing list: what a settings file from before routing reads as. */
const EMPTY_ROUTING: unknown[] = [];

/**
 * New session (§13): a draft that looks and works like a session, with the session composer
 * (pickers, attachments, `@` and `/`, the send keys). Nothing exists until the first send starts
 * the session; the draft (text, options, work key) is kept in the browser until then.
 */
export function NewSessionPage({ projectId }: { projectId: string }) {
  const loaded = useSnapshot().data !== undefined;
  const project = useProject(projectId);
  const runnerProviders = useSnapshotData((s) => s.runner.providers, []);
  // The project's own model lists, so its default and its config's models resolve (#643).
  const { providers } = useProjectProviders(projectId, runnerProviders);
  const defaultAutonomy = useSnapshotData<AutonomyLevel>(
    (s) => s.settings.autonomy.default,
    "auto",
  );
  // Settings → Providers → Agent sessions: provider, model and effort.
  const agent = useSnapshotData((s) => s.settings.providers.agent, null);
  // Settings → Providers → routing for agents (`docs/foundation.md` §6).
  const routingStored = useSnapshotData((s) => s.settings.routing.agent, EMPTY_ROUTING);
  const routing = useMemo(() => routeList(routingStored), [routingStored]);
  const draft = useNewSessionStore((s) => getNewSessionDraft(s, projectId));
  const { setChoice, setWorkKey } = useNewSessionStore.getState();
  const client = useClient();
  // API-key connections (`docs/foundation.md` §4), offered beside the CLIs' own sign-ins.
  const connections = useQuery({
    queryKey: ["connections"],
    queryFn: () => client.connections.list(),
  }).data;
  const resolved = useMemo(
    () =>
      resolveDraftChoice(draft.choice, {
        providers,
        project,
        agent,
        defaultAutonomy,
        connections,
        routing,
      }),
    [draft.choice, providers, project, agent, defaultAutonomy, connections, routing],
  );
  const start = useStartDraft(projectId, resolved, draft.workKey);
  const checks = useProjectChecks(projectId);

  // Open ready to type, like a session.
  useEffect(() => useComposerStore.getState().focus(), []);

  // Nothing until the snapshot has loaded, so a cold start never flashes "not found".
  if (!loaded) return null;
  if (!project) {
    return (
      <EmptyState icon={<FolderX />} title="Project not found" className="flex-1">
        It may have been archived.
      </EmptyState>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="new-session">
      <NewSessionHeader
        project={project}
        workKey={draft.workKey}
        onWorkKey={(key) => setWorkKey(projectId, key)}
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <EmptyState icon={<MessageSquareDashed />} title="New session" className="flex-1">
          {resolved.workspace === "repo_root"
            ? "Describe the task. The agent works in the project folder itself: it isn't a git repository, so there is no worktree."
            : "Describe the task. The agent works in its own worktree and branch."}{" "}
          Nothing is created until you send.
        </EmptyState>
      </div>
      {start.conflict && (
        <div className="mx-auto w-full max-w-[46rem] px-3 pb-2 sm:px-6">
          <ConflictCard
            conflict={start.conflict}
            decideWith={start.decide}
            onResolved={start.onConflictResolved}
            startBlocked={start.startBlocked}
            replace
          />
        </div>
      )}
      <Composer
        draftKey={newSessionDraftKey(projectId)}
        source={{ kind: "project", projectId, provider: resolved.provider?.id ?? null }}
        placeholder="Describe the task — @ to mention files, / for commands and skills"
        options={
          <DraftOptions
            // The runner's lists: the picker swaps in the project's own itself.
            providers={runnerProviders}
            choice={draft.choice}
            resolved={resolved}
            checks={checks}
            projectId={projectId}
            projectPath={project.path}
            connections={connections}
            onChange={(choice) => setChoice(projectId, choice)}
          />
        }
        sending={start.sending}
        onSend={(input) => start.send(input)}
      />
    </div>
  );
}
