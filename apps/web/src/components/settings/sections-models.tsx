import {
  CAPABILITIES,
  type Capability,
  type CatalogModel,
  type ModelCatalog,
  type ModelProfilesResponse,
  mediaSourceKind,
} from "@agent-rishi/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useClient } from "@/lib/api";
import { snapshotKey, useSnapshotData } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { ProfileFiles } from "./profile-editor";
import { SettingRow, SettingsSection } from "./settings-ui";

export const modelsKey = ["models"] as const;
const catalogKey = [...modelsKey, "catalog"] as const;
const profilesKey = [...modelsKey, "profiles"] as const;

/** How each capability reads (`docs/foundation.md` §5). */
export const CAPABILITY_LABELS: Record<Capability, string> = {
  "code-agent": "Code agent",
  reasoning: "Reasoning",
  chat: "Chat",
  indic: "Indian languages",
  speech: "Speech",
  image: "Image",
  video: "Video",
  utility: "Utility",
};

const ORIGIN_WORDS = { probe: "checked", profile: "the profile", owner: "you" } as const;

/** Where a model's capability came from, in words, or that the owner took it away. */
export function capabilityTitle(model: CatalogModel, c: Capability): string {
  const label = CAPABILITY_LABELS[c];
  if (model.removed.includes(c)) return `${label}: you took it away`;
  const origins = model.origins[c];
  if (!origins?.length) return `${label}: not given`;
  return `${label}: from ${origins.map((o) => ORIGIN_WORDS[o]).join(", ")}`;
}

/** The value the profile select uses for the built-in profile: no file can have this name. */
export const BUILT_IN_VALUE = "(built-in)";

/**
 * Settings › Models: the model profile in use, and every known model with what it can do and
 * what the profile allows it for (`docs/foundation.md` §5). Capabilities can be given or taken
 * away here, on top of what probing and the profile give.
 */
export function ModelSettings() {
  const client = useClient();
  const profiles = useQuery({ queryKey: profilesKey, queryFn: () => client.models.profiles() });
  const catalog = useQuery({ queryKey: catalogKey, queryFn: () => client.models.catalog() });
  return (
    <>
      <SettingsSection
        title="Model profile"
        description="A profile says which models may be used for each capability, and can give models capabilities. Profiles are YAML files; the built-in one allows everything."
      >
        {profiles.data?.locked ? (
          <ManagedProfile data={profiles.data} />
        ) : (
          <ProfileChooser data={profiles.data} />
        )}
      </SettingsSection>
      {!profiles.data?.locked && <ProfileFiles data={profiles.data} />}
      <SettingsSection
        title="Models"
        description="Every model of your CLI sign-ins and connections. A CLI's own models, and connection models that passed the tool-call check, can run agents; the profile and your own choices here add the rest."
      >
        {catalog.data?.warnings.map((w) => (
          <div key={w} role="status" className="px-4 py-2 text-xs text-status-waiting">
            {w}
          </div>
        ))}
        {catalog.data && catalog.data.models.length === 0 && (
          <div className="px-4 py-3.5 text-[13px] text-muted-foreground">No models known yet.</div>
        )}
        {catalog.data && <ModelGroups catalog={catalog.data} />}
      </SettingsSection>
    </>
  );
}

function ManagedProfile({ data }: { data: ModelProfilesResponse }) {
  const client = useClient();
  const { activeProfile, dir } = data;
  const name = activeProfile.name;
  const file = useQuery({
    queryKey: [...modelsKey, "managed-profile", name],
    queryFn: () => (name ? client.models.profileFile(name) : null),
    enabled: Boolean(name) && !activeProfile.error,
  });
  return (
    <div className="space-y-2 px-4 py-3 text-[13px]">
      <p>
        <strong>{activeProfile.label}</strong> · Managed by your administrator
      </p>
      <p className="font-mono text-xs text-muted-foreground">
        {dir}/{name}.yaml
      </p>
      {activeProfile.error && (
        <p role="alert" className="text-destructive">
          {activeProfile.error}. Ask your administrator to restore the profile before running
          models.
        </p>
      )}
      {file.isError && <p role="status">The profile could not be read. Refresh to try again.</p>}
      {file.data && (
        <details>
          <summary className="cursor-pointer">View profile</summary>
          <pre className="mt-2 max-h-80 overflow-auto rounded-md bg-muted p-3 text-xs">
            {file.data.text}
          </pre>
        </details>
      )}
    </div>
  );
}

function ProfileChooser({ data }: { data: ModelProfilesResponse | undefined }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const active = useSnapshotData((s) => s.settings.models.profile, null);
  const choose = useMutation({
    mutationFn: (profile: string | null) => client.updateSettings({ models: { profile } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: snapshotKey });
      void queryClient.invalidateQueries({ queryKey: modelsKey });
    },
    onError: (e) => toast.error("Profile not changed", { description: e.message }),
  });
  if (!data) return null;
  const current = data.active === active ? data.activeProfile : null;
  return (
    <>
      <SettingRow
        label="Profile in use"
        help={
          <>
            Files are <span className="font-mono">{"<name>.yaml"}</span> in{" "}
            <span className="font-mono">{data.dir}</span>.
          </>
        }
      >
        <select
          aria-label="Model profile"
          className="h-8 rounded-md border border-border bg-background px-2 text-xs"
          value={active ?? BUILT_IN_VALUE}
          disabled={choose.isPending}
          onChange={(e) => choose.mutate(e.target.value === BUILT_IN_VALUE ? null : e.target.value)}
        >
          <option value={BUILT_IN_VALUE}>{data.builtIn.label}</option>
          {/* A chosen name no file has (or no file could have) stays shown until replaced. */}
          {active !== null && !data.profiles.some((p) => p.name === active) && (
            <option value={active} disabled>
              {active || "(empty name)"} (missing)
            </option>
          )}
          {data.profiles.map((p) => (
            <option key={p.name} value={p.name ?? ""}>
              {p.label}
              {p.error ? " (has an error)" : ""}
            </option>
          ))}
        </select>
      </SettingRow>
      {current?.description && (
        <div className="px-4 pb-3 text-xs text-muted-foreground">{current.description}</div>
      )}
      {current?.error && (
        <div
          role="alert"
          className="px-4 pb-3 text-xs text-destructive"
          data-testid="profile-error"
        >
          {current.error}. Until it is fixed, this profile allows no model. Choose the built-in
          profile to allow everything again.
        </div>
      )}
    </>
  );
}

function ModelGroups({ catalog }: { catalog: ModelCatalog }) {
  const groups = new Map<string, CatalogModel[]>();
  for (const m of catalog.models) {
    const list = groups.get(m.source) ?? [];
    list.push(m);
    groups.set(m.source, list);
  }
  return (
    <>
      {[...groups.entries()].map(([source, models]) => (
        <ModelGroup key={source} models={models} />
      ))}
    </>
  );
}

function ModelGroup({ models }: { models: CatalogModel[] }) {
  const [open, setOpen] = useState(false);
  const first = models[0];
  if (!first) return null;
  const blocked = models.filter((m) => m.allowed.length === 0).length;
  return (
    <div data-testid="model-group">
      <button
        type="button"
        className="flex w-full items-center gap-2 px-4 py-3 text-left"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
        <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium">
          {first.sourceLabel}
        </span>
        <span className="shrink-0 text-2xs text-muted-foreground">
          {models.length} {models.length === 1 ? "model" : "models"}
          {blocked > 0 && ` · ${blocked} not allowed`}
        </span>
      </button>
      {open && (
        <div className="space-y-2 border-t border-border bg-background/40 px-4 py-3">
          {models.map((m) => (
            <ModelRow key={m.model} model={m} />
          ))}
        </div>
      )}
    </div>
  );
}

function ModelRow({ model }: { model: CatalogModel }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const change = useMutation({
    // The server works the change out from what probing and the profile give now.
    mutationFn: (c: Capability) =>
      client.models.setCapability({
        source: model.source,
        model: model.model,
        capability: c,
        enabled: !model.capabilities.includes(c),
      }),
    // Fetched again rather than taken from the answer, which a later one could have overtaken.
    onSettled: () => void queryClient.invalidateQueries({ queryKey: catalogKey }),
    onError: (e) => toast.error("Not changed", { description: e.message }),
  });
  const media = mediaSourceKind(model.source);
  const capabilities = media ? [media] : CAPABILITIES;
  const allowedAll = !media && model.allowed.length === capabilities.length;
  return (
    <div data-testid="catalog-model">
      <div className="flex items-baseline gap-2">
        <span className="truncate font-mono text-2xs">{model.model}</span>
        {model.name && model.name !== model.model && (
          <span className="truncate text-2xs text-muted-foreground">{model.name}</span>
        )}
        <span
          className={cn(
            "ml-auto shrink-0 text-2xs",
            model.allowed.length === 0 ? "text-status-waiting" : "text-muted-foreground",
          )}
          data-testid="model-allowed"
        >
          {model.allowed.length === 0
            ? "Not allowed by the profile"
            : allowedAll
              ? ""
              : `Allowed for ${model.allowed.map((c) => CAPABILITY_LABELS[c]).join(", ")}`}
        </span>
      </div>
      <div className="mt-1 flex flex-wrap gap-1">
        {capabilities.map((c) => {
          const on = model.capabilities.includes(c);
          return (
            <button
              key={c}
              type="button"
              aria-pressed={on}
              disabled={change.isPending}
              title={capabilityTitle(model, c)}
              aria-label={`${CAPABILITY_LABELS[c]} for ${model.model}`}
              onClick={() => change.mutate(c)}
              className={cn(
                "rounded border px-1.5 py-0.5 text-2xs",
                on
                  ? "border-primary/40 bg-primary/10 text-foreground"
                  : "border-border text-muted-foreground",
                model.removed.includes(c) && "line-through",
              )}
            >
              {CAPABILITY_LABELS[c]}
            </button>
          );
        })}
      </div>
    </div>
  );
}
