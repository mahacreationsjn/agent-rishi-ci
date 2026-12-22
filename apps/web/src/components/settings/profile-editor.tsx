import {
  BUILT_IN_PROFILE,
  CAPABILITIES,
  type ModelProfilesResponse,
  type ProfileFile,
} from "@agent-rishi/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2, X } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useClient } from "@/lib/api";
import { useModelPolicy } from "@/lib/model-policy";
import {
  emptyRow,
  profileFileName,
  profileFromRows,
  type RuleRow,
  rowsFromProfile,
  sourceSuggestions,
} from "@/lib/profile-rules";
import { useSnapshotData } from "@/lib/queries";
import { SettingRow, SettingsSection } from "./settings-ui";

const modelsKey = ["models"] as const;
const selectClass = "h-7 rounded-md border border-border bg-background px-1.5 text-xs";
const CAPABILITY_TEXT: Record<string, string> = {
  "*": "Every capability",
  "code-agent": "Code agent",
  reasoning: "Reasoning",
  chat: "Chat",
  indic: "Indian languages",
  speech: "Speech",
  image: "Image",
  video: "Video",
  utility: "Utility",
};

/**
 * Settings › Models › Profile files (`docs/foundation.md` §5, F7c): make a profile, change its
 * rules, or delete one. The files stay plain YAML, so they can still be edited by hand; a save
 * keeps their comments outside the rules, and is refused if the file changed since it was
 * opened, so an edit made elsewhere isn't lost.
 */
export function ProfileFiles({ data }: { data: ModelProfilesResponse | undefined }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const active = useSnapshotData((s) => s.settings.models.profile, null);
  const [editing, setEditing] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [from, setFrom] = useState("");
  const name = profileFileName(typed);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: modelsKey });
  const create = useMutation({
    mutationFn: async () => {
      // The file chosen to start from, as it is now; never the built-in one in its place.
      const base = from ? (await client.models.profileFile(from)).profile : BUILT_IN_PROFILE;
      if (!base) throw new Error(`${from}.yaml has an error now; fix it or start from another`);
      const profile = { ...base, name: typed.trim() || name };
      return client.models.saveProfile(name, { profile, create: true });
    },
    onSuccess: (made) => {
      setTyped("");
      refresh();
      setEditing(made.name);
      toast.success(`${made.name}.yaml made`);
    },
    onError: (e) => toast.error("Profile not made", { description: e.message }),
  });
  const remove = useMutation({
    mutationFn: (file: string) => client.models.removeProfile(file),
    onSuccess: (_, file) => {
      setConfirming(null);
      if (editing === file) setEditing(null);
      refresh();
      toast.success(`${file}.yaml deleted`);
    },
    onError: (e) => toast.error("Not deleted", { description: e.message }),
  });
  if (!data) return null;
  const valid = data.profiles.filter((p) => !p.error && p.name);
  return (
    <SettingsSection
      title="Profile files"
      description="Make a profile, change which models it allows and the capabilities it gives, or delete one. The files stay YAML you can also edit by hand."
    >
      {data.profiles.map((p) => (
        <div key={p.name} className="flex items-center gap-2 px-4 py-2" data-testid="profile-file">
          <span className="min-w-0 flex-1 truncate text-[13px]">
            {p.label}{" "}
            <span className="font-mono text-2xs text-muted-foreground">{p.name}.yaml</span>
            {p.error && <span className="text-2xs text-destructive"> · has an error</span>}
            {p.name === active && <span className="text-2xs text-status-done"> · in use</span>}
          </span>
          <Button
            size="sm"
            variant="outline"
            className="h-7"
            onClick={() => setEditing(editing === p.name ? null : p.name)}
          >
            {editing === p.name ? "Close" : "Edit"}
          </Button>
          {confirming === p.name ? (
            <Button
              size="sm"
              variant="destructive"
              className="h-7"
              disabled={remove.isPending}
              onClick={() => p.name && remove.mutate(p.name)}
            >
              Delete {p.name}.yaml
            </Button>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              className="h-7"
              disabled={p.name === active}
              title={p.name === active ? "Choose another profile first" : "Delete this file"}
              aria-label={`Delete ${p.name}`}
              onClick={() => setConfirming(p.name)}
            >
              <Trash2 />
            </Button>
          )}
        </div>
      ))}
      {editing && <ProfileEditor key={editing} name={editing} onSaved={refresh} />}
      <SettingRow label="New profile" help={name ? `Saved as ${name}.yaml` : undefined}>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            aria-label="New profile name"
            placeholder="Team"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            className="h-8 w-40 text-xs"
          />
          <select
            aria-label="Start the new profile from"
            className={selectClass}
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          >
            <option value="">The built-in profile</option>
            {valid.map((p) => (
              <option key={p.name} value={p.name ?? ""}>
                {p.label}
              </option>
            ))}
          </select>
          <Button size="sm" disabled={!name || create.isPending} onClick={() => create.mutate()}>
            Make
          </Button>
        </div>
      </SettingRow>
    </SettingsSection>
  );
}

/** One profile's name, description and rules, saved together. */
export function ProfileEditor({ name, onSaved }: { name: string; onSaved: () => void }) {
  const client = useClient();
  // Read once for the form: the draft and the content it was made on go together (a save on
  // it is refused if the file changed since). Reopening the editor reads the file again.
  const file = useQuery({
    queryKey: [...modelsKey, "profile", name],
    queryFn: () => client.models.profileFile(name),
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchOnMount: "always",
  });
  if (file.error) {
    return (
      <div role="alert" className="px-4 py-2 text-xs text-destructive">
        {file.error.message}
      </div>
    );
  }
  // The form starts from the file as read now, not from a copy kept since it was last open.
  if (!file.data || !file.isFetchedAfterMount) return null;
  if (!file.data.profile) {
    return (
      <div className="space-y-2 px-4 py-2 text-xs" data-testid="profile-broken">
        <div role="alert" className="text-destructive">
          {file.data.error}. Fix the file by hand; it reads:
        </div>
        <pre className="max-h-60 overflow-auto rounded bg-accent p-2 font-mono text-2xs">
          {file.data.text}
        </pre>
      </div>
    );
  }
  return <RulesForm file={file.data} onSaved={onSaved} />;
}

function RulesForm({ file, onSaved }: { file: ProfileFile; onSaved: () => void }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const policy = useModelPolicy();
  const cliIds = useSnapshotData((s) => s.runner.providers.map((p) => p.id), []);
  const profile = file.profile ?? BUILT_IN_PROFILE;
  const [label, setLabel] = useState(profile.name);
  const [description, setDescription] = useState(profile.description ?? "");
  const [rows, setRows] = useState<RuleRow[]>(() => rowsFromProfile(profile));
  // The content this draft was made on; moves on only with this form's own save.
  const [base, setBase] = useState(file.digest);
  const suggestions = sourceSuggestions(
    cliIds,
    (policy?.connections ?? []).flatMap((c) => (c.uniqueName ? [c.uniqueName] : [])),
  );
  const listId = `profile-sources-${file.name}`;
  const set = (key: string, change: Partial<RuleRow>) =>
    setRows((all) => all.map((r) => (r.key === key ? { ...r, ...change } : r)));
  const save = useMutation({
    mutationFn: () =>
      client.models.saveProfile(file.name, {
        profile: profileFromRows({ name: label, description }, rows),
        digest: base,
      }),
    onSuccess: (saved) => {
      setBase(saved.digest);
      queryClient.setQueryData([...modelsKey, "profile", file.name], saved);
      onSaved();
      toast.success(`${file.name}.yaml saved`);
    },
    onError: (e) => toast.error("Not saved", { description: e.message }),
  });
  const part = (which: RuleRow["part"]) => (
    <div className="space-y-1.5">
      <div className="text-2xs font-medium text-muted-foreground">
        {which === "allow"
          ? "Allowed: the models each capability may use (a capability with no rule allows nothing)"
          : "Tags: capabilities this profile gives models"}
      </div>
      {rows
        .filter((r) => r.part === which)
        .map((r) => (
          <div key={r.key} className="flex items-center gap-1.5" data-testid="rule-row">
            <select
              aria-label="Capability"
              className={selectClass}
              value={r.capability}
              onChange={(e) => set(r.key, { capability: e.target.value as RuleRow["capability"] })}
            >
              {(which === "allow" ? ["*", ...CAPABILITIES] : CAPABILITIES).map((c) => (
                <option key={c} value={c}>
                  {CAPABILITY_TEXT[c]}
                </option>
              ))}
            </select>
            <Input
              aria-label="Source"
              list={listId}
              value={r.source}
              onChange={(e) => set(r.key, { source: e.target.value, baseUrl: undefined })}
              className="h-7 w-40 shrink-0 font-mono text-xs"
            />
            {r.baseUrl && (
              <span className="max-w-40 truncate font-mono text-2xs" title={r.baseUrl}>
                at {r.baseUrl}
              </span>
            )}
            <Input
              aria-label="Models"
              placeholder="Model ids or patterns, e.g. sarvam-*"
              value={r.models}
              onChange={(e) => set(r.key, { models: e.target.value })}
              className="h-7 min-w-0 flex-1 font-mono text-xs"
            />
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-1.5"
              aria-label="Remove this rule"
              onClick={() => setRows((all) => all.filter((x) => x.key !== r.key))}
            >
              <X />
            </Button>
          </div>
        ))}
      <Button
        size="sm"
        variant="outline"
        className="h-7"
        onClick={() => setRows((all) => [...all, emptyRow(which)])}
      >
        <Plus /> {which === "allow" ? "Allow models" : "Give a capability"}
      </Button>
    </div>
  );
  return (
    <div
      className="space-y-3 border-y border-border bg-background/40 px-4 py-3 text-xs"
      data-testid="profile-editor"
    >
      <datalist id={listId}>
        {suggestions.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label="Profile name"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          className="h-8 w-48 text-xs"
        />
        <Input
          aria-label="Profile description"
          placeholder="What it is for"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          className="h-8 min-w-60 flex-1 text-xs"
        />
      </div>
      <div className="text-2xs text-muted-foreground">
        A source is <span className="font-mono">*</span>, <span className="font-mono">sign-in</span>
        , <span className="font-mono">sign-in:&lt;cli&gt;</span>, a provider such as{" "}
        <span className="font-mono">anthropic</span>, or{" "}
        <span className="font-mono">connection:&lt;name&gt;</span>. In models,{" "}
        <span className="font-mono">*</span> is anything and <span className="font-mono">?</span>{" "}
        one character.
      </div>
      {part("allow")}
      {part("tags")}
      <div className="flex justify-end">
        <Button size="sm" disabled={!label.trim() || save.isPending} onClick={() => save.mutate()}>
          Save {file.name}.yaml
        </Button>
      </div>
    </div>
  );
}
