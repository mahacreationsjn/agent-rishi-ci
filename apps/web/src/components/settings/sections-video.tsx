import type { SettingsPatch, VideoRouting } from "@agent-rishi/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useClient } from "@/lib/api";
import { useSnapshotData } from "@/lib/queries";
import { SecretField } from "./secret-field";
import { SettingRow, SettingsSection, useSettings } from "./settings-ui";

const selectClass = "h-8 rounded-md border border-border bg-background px-2 text-xs";
const modes = [
  { id: "off", label: "Off" },
  { id: "auto", label: "Auto" },
  { id: "pinned", label: "Pinned" },
] as const;

export function VideoSettings() {
  const client = useClient();
  const queryClient = useQueryClient();
  const { settings, update } = useSettings();
  const [projectId, setProjectId] = useState("");
  const projects = useSnapshotData((s) => s.projects, []);
  const video = settings.videoGeneration;
  const override = video.projects[projectId];
  const route = override ?? video;
  const connections = useQuery({
    queryKey: ["video-connections", settings.models],
    queryFn: () => client.video.connections(),
  });
  const jobs = useQuery({
    queryKey: ["video-jobs"],
    queryFn: () => client.video.jobs(),
    refetchInterval: 5_000,
  });
  const cancel = useMutation({
    mutationFn: client.video.cancel,
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["video-jobs"] }),
    onError: (error) => toast.error(error.message),
  });
  const apply = (value: VideoRouting | null) => {
    if (projectId) {
      return update({ videoGeneration: { projects: { [projectId]: value } } } as SettingsPatch);
    }
    if (value) return update({ videoGeneration: value });
  };
  const reordered = (id: string, direction: -1 | 1) => {
    const index = route.connections.indexOf(id);
    const order = [...route.connections];
    const [entry] = order.splice(index, 1);
    if (entry) order.splice(index + direction, 0, entry);
    return apply({ mode: route.mode, connections: order });
  };
  const engines = connections.data ?? [];
  const ordered = [
    ...route.connections,
    ...engines.map((engine) => engine.id).filter((id) => !route.connections.includes(id)),
  ];
  const visibleJobs = jobs.data?.filter((job) => !projectId || job.projectId === projectId);

  return (
    <>
      <SettingsSection title="Video generation">
        <SettingRow label="Apply to">
          <select
            className={selectClass}
            aria-label="Video settings scope"
            value={projectId}
            onChange={(event) => setProjectId(event.currentTarget.value)}
          >
            <option value="">All projects by default</option>
            {projects
              .filter((project) => !project.archivedAt)
              .map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
          </select>
        </SettingRow>
        <SettingRow
          label="Routing"
          help="Auto uses the first eligible connection. Pinned uses the first connection only."
        >
          <div className="flex flex-wrap items-center gap-2">
            <select
              className={selectClass}
              aria-label="Video routing mode"
              value={route.mode}
              onChange={(event) => {
                const mode = modes.find((option) => option.id === event.currentTarget.value)?.id;
                if (mode) void apply({ mode, connections: route.connections });
              }}
            >
              {modes.map(({ id, label }) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
            {projectId && override && (
              <Button size="sm" variant="ghost" onClick={() => apply(null)}>
                Use defaults
              </Button>
            )}
          </div>
        </SettingRow>
        {connections.isError && (
          <p role="alert" className="px-4 py-2 text-xs text-destructive">
            {connections.error.message}
          </p>
        )}
        {ordered.map((id) => {
          const engine = engines.find((candidate) => candidate.id === id);
          const index = route.connections.indexOf(id);
          const label = engine?.label ?? id;
          return (
            <SettingRow
              key={id}
              label={label}
              help={
                engine?.reason ??
                (engine
                  ? `${engine.model} · ${engine.configured ? "Key configured" : "Needs a key"}`
                  : undefined)
              }
            >
              <div className="flex flex-wrap items-center gap-1">
                {index >= 0 && (
                  <>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`Move ${label} up`}
                      disabled={index === 0}
                      onClick={() => reordered(id, -1)}
                    >
                      <ArrowUp />
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`Move ${label} down`}
                      disabled={index === route.connections.length - 1}
                      onClick={() => reordered(id, 1)}
                    >
                      <ArrowDown />
                    </Button>
                  </>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    apply({
                      mode: route.mode,
                      connections:
                        index < 0
                          ? [...route.connections, id]
                          : route.connections.filter((item) => item !== id),
                    })
                  }
                >
                  {index < 0 ? "Use" : "Remove"}
                </Button>
              </div>
            </SettingRow>
          );
        })}
        {engines.some((engine) => engine.id === "gemini") && (
          <SettingRow label="Gemini API key">
            <SecretField
              secret="gemini.apiKey"
              label="Gemini API key"
              onChange={() =>
                void queryClient.invalidateQueries({ queryKey: ["video-connections"] })
              }
            />
          </SettingRow>
        )}
      </SettingsSection>
      <SettingsSection title="Recent video jobs">
        {jobs.isError && (
          <p role="alert" className="px-4 py-2 text-xs text-destructive">
            {jobs.error.message}
          </p>
        )}
        {jobs.isSuccess && !visibleJobs?.length && (
          <p className="px-4 py-3 text-xs text-muted-foreground">No video jobs.</p>
        )}
        {visibleJobs?.map((job) => (
          <SettingRow
            key={job.jobId}
            label={job.state.replaceAll("_", " ")}
            help={[job.connection, job.model, job.reason ?? job.relativePath]
              .filter(Boolean)
              .join(" · ")}
          >
            <div className="flex items-center gap-2">
              {job.state === "completed" && job.artifactId && (
                <Button asChild variant="outline" size="sm">
                  <a href={client.artifactUrl(job.artifactId)} download>
                    Download MP4
                  </a>
                </Button>
              )}
              {job.cancelAvailable && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={cancel.isPending}
                  onClick={() => cancel.mutate(job.jobId)}
                >
                  Cancel
                </Button>
              )}
            </div>
          </SettingRow>
        ))}
      </SettingsSection>
    </>
  );
}
