import type { MemoryEntry, Project } from "@agent-rishi/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Ban, Check, Pencil, Plus, Undo2, X } from "lucide-react";
import { type FormEvent, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useClient } from "@/lib/api";
import { ago } from "@/lib/format";
import { useSnapshotData } from "@/lib/queries";
import { SettingRow, SettingsSection, useSettings } from "./settings-ui";

const memoryKey = ["memory"] as const;

/** The entries, read again whenever the page is shown: the orchestrator adds some too. */
function useMemory(projectId?: string) {
  const client = useClient();
  return useQuery({
    queryKey: [...memoryKey, projectId ?? null],
    queryFn: () => client.memory.list(projectId),
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
  });
}

function useMemoryChange<T>(run: (input: T) => Promise<unknown>, failed?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSettled: () => queryClient.invalidateQueries({ queryKey: memoryKey }),
    onError: (e: Error) => {
      if (failed) toast.error(failed, { description: e.message });
    },
  });
}

/** Settings › Memory (§8.5): the switch, and all the user wants remembered. */
export function MemorySettings() {
  const { settings, update } = useSettings();
  const memory = useMemory();
  return (
    <>
      <SettingsSection
        title="Memory"
        description="What the orchestrator and the project managers know in every conversation, without being told again."
      >
        <SettingRow
          label="Use the memory"
          help="Off: no agent gets any of it, no conversation gets anything from it from its next message on, and the orchestrator can't save anything new. Nothing is deleted. What a conversation was already given stays in that conversation."
        >
          <Switch
            aria-label="Use the memory"
            checked={settings.memory.inConversations}
            onCheckedChange={(v) => update({ memory: { inConversations: v } })}
          />
        </SettingRow>
        <SettingRow
          label="Also in agents' work"
          help="Experimental: a first measurement found no clear gain, so it is off unless you turn it on. The factory's builders and reviewers, and long-term handoffs, get what is about their work, never in work where someone the project doesn't trust has a part. Builders suggest what they learned."
        >
          <Switch
            aria-label="Also in agents' work"
            disabled={!settings.memory.inConversations}
            checked={settings.memory.inConversations && settings.memory.inAgentWork}
            onCheckedChange={(v) => update({ memory: { inAgentWork: v } })}
          />
        </SettingRow>
      </SettingsSection>
      <Suggestions entries={memory.data} />
      <SettingsSection
        title="What you want remembered"
        description="Add something here, or tell the orchestrator “remember that…”. Passwords and keys are refused. A project's notes and lessons are on its own page, under Settings."
      >
        <AddForm />
        <Entries query={memory} empty="Nothing yet." />
      </SettingsSection>
    </>
  );
}

/** Project page › Settings: what is remembered for this project, with its notes and lessons. */
export function ProjectMemory({ project }: { project: Project }) {
  const memory = useMemory(project.id);
  const on = useSnapshotData((s) => s.settings.memory.inConversations, true);
  const others = memory.data?.filter((m) => m.from !== "user" && !m.waiting) ?? [];
  return (
    <>
      <SettingsSection
        title="Memory"
        description={`What the orchestrator and this project's manager should remember about ${project.name}.${on ? "" : " The memory is off in Settings › Memory, so they don't get it now."}`}
      >
        <AddForm projectId={project.id} />
        <Entries query={memory} empty="Nothing yet for this project." />
      </SettingsSection>
      <Suggestions entries={memory.data} />
      {others.length > 0 && (
        <SettingsSection
          title="Notes and lessons"
          description="The project manager gets those that are about your message. The notes are the project's .agent-rishi/notes.md; the lessons are the factory's, on the Overview tab. Change them there; here you can keep one out of the memory. What builders learned is kept only here."
        >
          <ul className="max-h-96 divide-y divide-border overflow-y-auto scroll-thin">
            {others.map((m) =>
              m.from === "agent" ? (
                <LearnedRow key={m.id} entry={m} />
              ) : (
                <CopyRow key={m.id} entry={m} />
              ),
            )}
          </ul>
        </SettingsSection>
      )}
    </>
  );
}

/** What builders say they learned, and the user hasn't decided on. Nothing while there is none. */
function Suggestions({ entries = [] }: { entries?: MemoryEntry[] }) {
  const waiting = entries.filter((m) => m.waiting);
  if (waiting.length === 0) return null;
  return (
    <SettingsSection
      title="Suggested by agents"
      description="Builders learned these at work. One you approve goes to the project's manager and into its agents' briefs. Left here, it is used by later builders only, once the factory merged its work and CI passed. One you dismiss isn't suggested again."
    >
      <ul className="max-h-96 divide-y divide-border overflow-y-auto scroll-thin">
        {waiting.map((m) => (
          <LearnedRow key={m.id} entry={m} />
        ))}
      </ul>
    </SettingsSection>
  );
}

/** What a builder learned: to approve or dismiss while it waits, to forget once it is used. */
function LearnedRow({ entry }: { entry: MemoryEntry }) {
  const client = useClient();
  const approve = useMemoryChange<void>(
    () => client.memory.approve(entry.id),
    "Couldn't approve it",
  );
  const dismiss = useMemoryChange<void>(
    () => client.memory.forget(entry.id),
    "Couldn't dismiss it",
  );
  const busy = approve.isPending || dismiss.isPending;
  const away = entry.waiting ? "Dismiss" : "Forget";
  return (
    <li className="flex items-start gap-2 px-4 py-3" data-testid="memory-learned">
      <EntryText entry={entry}>
        {entry.waiting ? (entry.projectName ?? "One project") : "Learned by a builder"} ·{" "}
        {ago(entry.createdAt)}
      </EntryText>
      {entry.waiting && (
        <RowButton
          label={`Approve: ${entry.text}`}
          title="Approve"
          disabled={busy}
          onClick={() => approve.mutate()}
        >
          <Check />
        </RowButton>
      )}
      <RowButton
        label={`${away}: ${entry.text}`}
        title={away}
        disabled={busy}
        onClick={() => dismiss.mutate()}
      >
        <X />
      </RowButton>
    </li>
  );
}

function AddForm({ projectId }: { projectId?: string }) {
  const client = useClient();
  const projects = useSnapshotData((s) => s.projects, []);
  const [text, setText] = useState("");
  const [scope, setScope] = useState("");
  const add = useMemoryChange(() =>
    client.memory.remember({ text: text.trim(), projectId: projectId ?? (scope || null) }),
  );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    add.mutate(undefined, { onSuccess: () => setText("") });
  };
  return (
    <form onSubmit={submit} className="space-y-2 px-4 py-3.5">
      <Textarea
        aria-label="What to remember"
        placeholder="One thing that makes sense on its own, such as: Answer me in Telugu."
        maxLength={1_000}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          add.reset();
        }}
      />
      <div className="flex flex-wrap items-center justify-end gap-2">
        {add.error && (
          <p role="alert" className="mr-auto text-2xs text-destructive">
            {add.error.message}
          </p>
        )}
        {!projectId && (
          <select
            aria-label="Remember for"
            className="h-8 max-w-full rounded-md border border-border bg-background px-2 text-xs"
            value={scope}
            onChange={(e) => setScope(e.target.value)}
          >
            <option value="">Every project</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        )}
        <Button type="submit" size="sm" disabled={text.trim().length < 3 || add.isPending}>
          <Plus aria-hidden /> Remember
        </Button>
      </div>
    </form>
  );
}

function Entries({ query, empty }: { query: ReturnType<typeof useMemory>; empty: string }) {
  const entries = query.data?.filter((m) => m.from === "user") ?? [];
  if (entries.length > 0) {
    return (
      <ul className="divide-y divide-border">
        {entries.map((m) => (
          <EntryRow key={m.id} entry={m} />
        ))}
      </ul>
    );
  }
  return (
    <p className="px-4 py-3.5 text-[13px] text-muted-foreground">
      {query.isError
        ? `Couldn't read the memory: ${query.error.message}`
        : query.isPending
          ? "Loading…"
          : empty}
    </p>
  );
}

function EntryRow({ entry }: { entry: MemoryEntry }) {
  const client = useClient();
  const [draft, setDraft] = useState<string | null>(null);
  const edit = useMemoryChange((text: string) => client.memory.edit(entry.id, { text }));
  const again = useMemoryChange(
    () => client.memory.remember({ text: entry.text, projectId: entry.projectId }),
    "Couldn't take it back",
  );
  const forget = useMemoryChange(() => client.memory.forget(entry.id), "Couldn't forget it");

  if (draft !== null) {
    const save = (e: FormEvent) => {
      e.preventDefault();
      edit.mutate(draft.trim(), { onSuccess: () => setDraft(null) });
    };
    return (
      <li className="px-4 py-3">
        <form onSubmit={save} className="space-y-2">
          <Textarea
            aria-label="Change what is remembered"
            autoFocus
            maxLength={1_000}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              edit.reset();
            }}
          />
          <div className="flex flex-wrap items-center justify-end gap-2">
            {edit.error && (
              <p role="alert" className="mr-auto text-2xs text-destructive">
                {edit.error.message}
              </p>
            )}
            <Button type="button" size="sm" variant="ghost" onClick={() => setDraft(null)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={draft.trim().length < 3 || edit.isPending}>
              Save
            </Button>
          </div>
        </form>
      </li>
    );
  }
  return (
    <li className="flex items-start gap-2 px-4 py-3" data-testid="memory-entry">
      <EntryText entry={entry}>
        {entry.projectId === null ? "Every project" : (entry.projectName ?? "One project")} ·{" "}
        {ago(entry.createdAt)}
      </EntryText>
      <RowButton
        label={`Change: ${entry.text}`}
        title="Change"
        onClick={() => setDraft(entry.text)}
      >
        <Pencil />
      </RowButton>
      <RowButton
        label={`Forget: ${entry.text}`}
        title="Forget"
        disabled={forget.isPending}
        onClick={() =>
          forget.mutate(undefined, {
            onSuccess: () =>
              toast.success("Forgotten", {
                action: { label: "Undo", onClick: () => again.mutate(undefined) },
              }),
          })
        }
      >
        <X />
      </RowButton>
    </li>
  );
}

/** A note or a lesson: its source decides what it says; here it can only be kept out. */
function CopyRow({ entry }: { entry: MemoryEntry }) {
  const client = useClient();
  const change = useMemoryChange<void>(
    () => (entry.keptOut ? client.memory.restore(entry.id) : client.memory.forget(entry.id)),
    "Couldn't change it",
  );
  const action = entry.keptOut ? "Use again" : "Keep out";
  return (
    <li className="flex items-start gap-2 px-4 py-3" data-testid="memory-copy">
      <EntryText entry={entry}>
        {entry.from === "notes" ? "Note" : "Lesson"}
        {entry.keptOut && " · kept out of the memory"}
      </EntryText>
      <RowButton
        label={`${action}: ${entry.text}`}
        title={action}
        disabled={change.isPending}
        onClick={() => change.mutate()}
      >
        {entry.keptOut ? <Undo2 /> : <Ban />}
      </RowButton>
    </li>
  );
}

function EntryText({ entry, children }: { entry: MemoryEntry; children: React.ReactNode }) {
  return (
    <div className={entry.keptOut ? "min-w-0 flex-1 opacity-60" : "min-w-0 flex-1"}>
      <p
        className="whitespace-pre-wrap break-words text-[13px] leading-snug"
        data-testid="memory-text"
      >
        {entry.text}
      </p>
      <p className="mt-0.5 text-2xs text-muted-foreground">{children}</p>
    </div>
  );
}

function RowButton({
  label,
  ...props
}: { label: string } & Omit<React.ComponentProps<typeof Button>, "variant" | "size">) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      className="shrink-0 text-muted-foreground"
      aria-label={label}
      {...props}
    />
  );
}
