import { isFactoryMode } from "@agent-rishi/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  AlertTriangle,
  Bot,
  FileText,
  Folder,
  FolderGit2,
  GitBranch,
  MessageSquarePlus,
} from "lucide-react";
import { useEffect, useRef } from "react";
import { AutomationsPanel } from "@/components/automations/automations-panel";
import { SectionLabel } from "@/components/common/bits";
import { AutonomyModeButton } from "@/components/factory/autonomy-dialog";
import { OpenFactoryViewButton } from "@/components/factory/factory-actions";
import { FactoryPanel } from "@/components/factory/factory-panel";
import { ProjectGithub } from "@/components/github/project-github";
import { ArchivedSessionsList, SessionsList } from "@/components/project/lists";
import { NowNext } from "@/components/project/now-next";
import { PlanningPanel } from "@/components/project/planning-panel";
import { ProjectExecution } from "@/components/project/project-execution";
import { ProjectFolderSync } from "@/components/project/project-folder-sync";
import { ProjectSettings } from "@/components/project/project-settings";
import { TeamsPanel } from "@/components/project/teams-panel";
import { ProjectMemory } from "@/components/settings/memory";
import { ProjectTile } from "@/components/shell/sidebar/project-group";
import { Button } from "@/components/ui/button";
import { ProjectSpendCard } from "@/components/usage/project-spend-card";
import { useProjectStatus } from "@/lib/orchestration";
import { useSnapshot } from "@/lib/queries";
import { activeSessions, type SessionView, sessionCounts } from "@/lib/session-filter";
import { cn } from "@/lib/utils";
import { PageHeader } from "./page-header";

export type ProjectTab = "overview" | "planning" | "github" | "settings";

const TAB_LABELS: Record<ProjectTab, string> = {
  overview: "Overview",
  planning: "Planning",
  github: "GitHub",
  settings: "Settings",
};

type ProjectSearch = { tab?: ProjectTab; archived?: boolean };

/** Project home: Now / Next, factory panel, sessions and automations, and GitHub (§8.4, §9). */
export function ProjectPage({
  projectId,
  tab,
  sessionView = "active",
}: {
  projectId: string;
  tab: ProjectTab;
  /** Active sessions, or the archived ones (the sidebar's "N archived" row opens these). */
  sessionView?: SessionView;
}) {
  const { data } = useSnapshot();
  const navigate = useNavigate();
  const { work } = useProjectStatus(projectId);
  const sessionsRef = useRef<HTMLElement>(null);
  const showArchived = sessionView === "archived";
  useEffect(() => {
    if (showArchived) sessionsRef.current?.scrollIntoView({ block: "start" });
  }, [showArchived]);
  const project = data?.projects.find((p) => p.id === projectId);
  if (!data || !project) return null;
  const counts = sessionCounts(data, projectId);
  const active = activeSessions(data.sessions, projectId);
  const plainWorkspace = !project.isGitRepo && project.kind === "local";
  const view = plainWorkspace && tab === "github" ? "overview" : tab;
  const factory = project.isGitRepo && isFactoryMode(project.autonomyMode);
  const titleOf = (id: string | null) => data.sessions.find((s) => s.id === id)?.title ?? null;
  const go = (search: ProjectSearch) =>
    void navigate({ to: "/projects/$projectId", params: { projectId }, search, replace: true });
  const tabSearch: ProjectSearch = {
    ...(view === "overview" ? {} : { tab: view }),
    ...(showArchived ? { archived: true } : {}),
  };

  return (
    <>
      <PageHeader
        icon={<ProjectTile project={project} className="size-5 text-2xs" />}
        title={project.name}
        meta={
          <span className="flex items-center gap-2">
            {project.kind === "github" ? (
              <span className="flex items-center gap-1" data-testid="project-github-repo">
                <GitBranch className="size-3" /> {project.github.owner}/{project.github.repo}
                {project.remoteWarning && (
                  <button
                    type="button"
                    onClick={() => go({ tab: "github" })}
                    title="The folder's origin no longer names this repository"
                    aria-label="GitHub remote missing or changed"
                    className="text-status-waiting"
                  >
                    <AlertTriangle className="size-3" />
                  </button>
                )}
              </span>
            ) : plainWorkspace ? (
              <span className="flex items-center gap-1">
                <Folder className="size-3" /> Workspace
              </span>
            ) : (
              <span className="flex items-center gap-1">
                <FolderGit2 className="size-3" /> Local folder
              </span>
            )}
            <AutonomyModeButton project={project} />
          </span>
        }
        actions={
          <>
            {factory && <OpenFactoryViewButton projectId={projectId} />}
            <Button size="sm" variant="ghost" asChild>
              <Link to="/projects/$projectId/vision" params={{ projectId }}>
                <FileText /> Vision
              </Link>
            </Button>
            <Button size="sm" variant="outline" asChild>
              <Link to="/projects/$projectId/pm" params={{ projectId }}>
                <Bot /> Talk to the PM
              </Link>
            </Button>
            <Button size="sm" asChild>
              <Link to="/projects/$projectId/new" params={{ projectId }}>
                <MessageSquarePlus /> New session
              </Link>
            </Button>
          </>
        }
      />
      <div
        className="flex h-10 shrink-0 items-end gap-4 border-b border-border px-6"
        role="tablist"
      >
        {(["overview", "planning", "github", "settings"] as const)
          .filter((t) => t !== "github" || !plainWorkspace)
          .map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={view === t}
              onClick={() => go(t === "overview" ? {} : { tab: t })}
              className={cn(
                "-mb-px border-b-2 border-transparent pb-2 text-[13px] text-muted-foreground hover:text-foreground",
                view === t && "border-primary text-foreground",
              )}
            >
              {TAB_LABELS[t]}
            </button>
          ))}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto scroll-thin">
        <div className="mx-auto w-full max-w-6xl space-y-8 px-6 py-6">
          {view === "github" ? (
            <ProjectGithub project={project} />
          ) : view === "planning" ? (
            <>
              <PlanningPanel projectId={projectId} plainWorkspace={plainWorkspace} />
              <TeamsPanel projectId={projectId} />
            </>
          ) : view === "settings" ? (
            <div className="max-w-3xl">
              <ProjectSettings project={project} />
              {project.isGitRepo && <ProjectFolderSync project={project} />}
              <ProjectMemory project={project} />
              <ProjectExecution project={project} />
            </div>
          ) : (
            <>
              <NowNext work={work} projectId={projectId} titleOf={titleOf} />
              {factory && <FactoryPanel project={project} />}
              <ProjectSpendCard projectId={projectId} />
              <section ref={sessionsRef} className="scroll-mt-6" aria-label="Sessions">
                <div className="mb-2 flex items-center gap-3">
                  <SectionLabel>Sessions</SectionLabel>
                  <div className="flex items-center gap-1" role="tablist" aria-label="Show">
                    {(["active", "archived"] as const).map((view) => (
                      <button
                        key={view}
                        type="button"
                        role="tab"
                        aria-selected={sessionView === view}
                        onClick={() => {
                          const { archived: _archived, ...rest } = tabSearch;
                          go(view === "archived" ? { ...rest, archived: true } : rest);
                        }}
                        className={cn(
                          "rounded-md px-2 py-0.5 text-2xs text-muted-foreground transition-colors hover:text-foreground",
                          sessionView === view && "bg-accent text-foreground",
                        )}
                      >
                        {view === "active" ? "Active" : "Archived"} · {counts[view]}
                      </button>
                    ))}
                  </div>
                </div>
                {showArchived ? (
                  <ArchivedSessionsList projectId={projectId} />
                ) : active.length > 0 ? (
                  <SessionsList sessions={active} />
                ) : (
                  <div
                    className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border px-4 py-6 text-center text-xs text-muted-foreground"
                    data-testid="sessions-empty"
                  >
                    <p>
                      {project.isGitRepo
                        ? "No active sessions. A session is one agent working on one task."
                        : "No active sessions. New sessions work directly in this folder."}
                    </p>
                    <Button size="sm" asChild>
                      <Link to="/projects/$projectId/new" params={{ projectId }}>
                        <MessageSquarePlus /> Start a session
                      </Link>
                    </Button>
                  </div>
                )}
              </section>
              <section id="automations">
                <div className="mb-2 flex items-center gap-2">
                  <SectionLabel>Automations</SectionLabel>
                  <Link
                    to="/projects/$projectId/automations"
                    params={{ projectId }}
                    className="ml-auto text-2xs text-muted-foreground hover:text-foreground"
                  >
                    Manage, runs and templates →
                  </Link>
                </div>
                <AutomationsPanel projectId={projectId} compact />
              </section>
            </>
          )}
        </div>
      </div>
    </>
  );
}
