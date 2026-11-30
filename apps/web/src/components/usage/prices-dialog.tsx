import type { ModelPrice } from "@agent-rishi/contracts";
import { Pencil, Tag, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { NumberField } from "@/components/common/number-field";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ApiRequestError } from "@/lib/api/http";
import { useSaveUsageSettings, useUsageSettings } from "./api";
import { localToday, PROVIDER_NAMES } from "./format";

const FIELDS = [
  ["inputPerMTok", "Input"],
  ["outputPerMTok", "Output"],
  ["cacheReadPerMTok", "Cache read"],
  ["cacheWritePerMTok", "Cache write"],
] as const;

/** A price being typed: an empty price box counts as $0. */
type Draft = { provider: string; model: string } & Record<
  (typeof FIELDS)[number][0],
  number | null
>;

const emptyDraft: Draft = {
  provider: "claude",
  model: "",
  inputPerMTok: null,
  outputPerMTok: null,
  cacheReadPerMTok: null,
  cacheWritePerMTok: null,
};

/** The price table behind estimated costs: bundled list prices plus your overrides. */
export function PricesDialog() {
  const settings = useUsageSettings();
  const save = useSaveUsageSettings();
  const [draft, setDraftState] = useState<Draft>(emptyDraft);
  // The revision the draft was begun on: saved on it, so a change made elsewhere meanwhile is
  // refused rather than overwritten. Refused, the draft stays and Save goes again explicitly.
  const [base, setBase] = useState<number | null>(null);
  const [conflict, setConflict] = useState(false);
  // After a conflict, Save again waits for the prices as they are now: a read of them that
  // succeeds after the conflict (its own, a retry, or one finished later, such as on focus).
  // Only a settings fetch for the current conflict counts (a cache write from another change
  // doesn't): each conflict has its own number, and a fetch for an older one is ignored.
  const [stale, setStale] = useState(false);
  const conflictNo = useRef(0);
  const fresh = !stale;
  const readAgain = () => {
    const no = conflictNo.current;
    void settings.refetch().then((r) => {
      if (r.isSuccess && no === conflictNo.current) setStale(false);
    });
  };
  const current = settings.data?.settings;
  const overrides = current?.prices ?? [];
  const bundled = settings.data?.bundledPrices ?? [];
  const overridden = new Set(overrides.map((p) => `${p.provider}:${p.model}`));

  /**
   * Saved on the settings as they were read (their revision): changed elsewhere since, the save
   * is refused, the settings are read again, and the draft stays to look at and save again. The
   * draft can only be begun once the settings are read, so it always has its revision.
   */
  const setDraft = (next: Draft | ((d: Draft) => Draft)) => {
    if (!current) return;
    // After a conflict the draft takes no revision from what is shown: Save again uses the prices
    // as they are read again.
    if (base === null && !conflict) setBase(current.revision);
    setDraftState(next);
  };

  /**
   * Save the overrides on `revision`; refused because they changed since, nothing is lost and
   * `onConflict` runs (the draft's own, so removing an override never moves the draft's base).
   */
  const savePrices = (
    prices: ModelPrice[],
    message: string,
    revision: number,
    handlers: { after?: () => void; onConflict?: () => void } = {},
  ) => {
    if (!current) return;
    const { prices: _old, allowances: _a, episodes: _e, revision: _r, ...rest } = current;
    save.mutate(
      { ...rest, prices, revision },
      {
        onSuccess: () => {
          toast.success(message);
          handlers.after?.();
        },
        onError: (e) => {
          toast.error("Not saved", { description: e.message });
          if (e instanceof ApiRequestError && e.code === "settings_changed") {
            handlers.onConflict?.();
          }
        },
      },
    );
  };

  const add = () => {
    if (!draft.model.trim()) {
      toast.error("Enter a model id");
      return;
    }
    const price: ModelPrice = {
      provider: draft.provider.trim(),
      model: draft.model.trim(),
      inputPerMTok: draft.inputPerMTok ?? 0,
      outputPerMTok: draft.outputPerMTok ?? 0,
      cacheReadPerMTok: draft.cacheReadPerMTok ?? 0,
      cacheWritePerMTok: draft.cacheWritePerMTok ?? 0,
      asOf: localToday(),
    };
    const rest = overrides.filter(
      (p) => !(p.provider === price.provider && p.model === price.model),
    );
    if (!current) return;
    savePrices([...rest, price], `Price for ${price.model} saved`, base ?? current.revision, {
      after: () => {
        setDraftState(emptyDraft);
        setBase(null);
        setConflict(false);
        setStale(false);
      },
      // Saved again on the prices as they are now, once the owner chooses to.
      onConflict: () => {
        setConflict(true);
        setBase(null);
        conflictNo.current += 1;
        setStale(true);
        readAgain();
      },
    });
  };

  const edit = (p: ModelPrice) =>
    setDraft(() => ({
      provider: p.provider,
      model: p.model,
      inputPerMTok: p.inputPerMTok,
      outputPerMTok: p.outputPerMTok,
      cacheReadPerMTok: p.cacheReadPerMTok,
      cacheWritePerMTok: p.cacheWritePerMTok,
    }));

  const row = (p: ModelPrice, override: boolean) => (
    <TableRow key={`${override ? "o" : "b"}:${p.provider}:${p.model}`}>
      <TableCell className="py-1.5 text-muted-foreground">
        {PROVIDER_NAMES[p.provider] ?? p.provider}
      </TableCell>
      <TableCell className="py-1.5 font-mono">
        {p.model}
        {!override && overridden.has(`${p.provider}:${p.model}`) && (
          <span className="ml-1.5 text-2xs text-muted-foreground">(overridden)</span>
        )}
      </TableCell>
      {FIELDS.map(([k]) => (
        <TableCell key={k} className="py-1.5 text-right font-mono tabular-nums">
          ${p[k]}
        </TableCell>
      ))}
      <TableCell className="py-1.5 text-right text-2xs text-muted-foreground">{p.asOf}</TableCell>
      <TableCell className="py-1.5 text-right">
        {override ? (
          <Button
            variant="ghost"
            size="icon-xs"
            disabled={save.isPending}
            aria-label={`Remove ${p.model} override`}
            onClick={() =>
              current &&
              savePrices(
                overrides.filter((o) => o !== p),
                "Override removed",
                current.revision,
              )
            }
          >
            <Trash2 />
          </Button>
        ) : (
          <Button
            variant="ghost"
            size="icon-xs"
            disabled={save.isPending}
            aria-label={`Override ${p.model}`}
            onClick={() => edit(p)}
          >
            <Pencil />
          </Button>
        )}
      </TableCell>
    </TableRow>
  );

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm" className="h-8 gap-1.5 text-xs">
          <Tag className="size-3.5" /> Prices
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Model prices</DialogTitle>
          <DialogDescription>
            USD per million tokens. Estimated costs use these when a provider reports no cost (Codex
            always, Claude never). List prices are bundled with the date they were checked; your
            overrides win.
          </DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-3 gap-2 rounded-lg border border-border p-3 text-xs md:grid-cols-7">
          <Input
            aria-label="Provider"
            className="h-7"
            disabled={!current || save.isPending}
            value={draft.provider}
            onChange={(e) => setDraft({ ...draft, provider: e.target.value })}
            placeholder="provider"
          />
          <Input
            aria-label="Model id"
            className="col-span-2 h-7 font-mono"
            disabled={!current || save.isPending}
            value={draft.model}
            onChange={(e) => setDraft({ ...draft, model: e.target.value })}
            placeholder="model id"
          />
          {FIELDS.map(([k, label]) => (
            <NumberField
              key={k}
              aria-label={`${label} per million tokens`}
              decimal
              optional
              min={0}
              className="h-7"
              disabled={!current || save.isPending}
              value={draft[k]}
              onChange={(v) => setDraft((d) => ({ ...d, [k]: v }))}
              placeholder={label}
            />
          ))}
          <div className="col-span-3 flex items-center justify-end gap-2 md:col-span-7">
            {conflict && (
              <span role="status" className="text-2xs text-muted-foreground">
                Prices changed elsewhere since you began. Your draft is kept: save it again to apply
                it to the prices as they are now.
              </span>
            )}
            {conflict && !fresh && settings.isError && (
              <Button size="sm" variant="ghost" onClick={readAgain}>
                Read prices again
              </Button>
            )}
            <Button size="sm" onClick={add} disabled={save.isPending || !current || !fresh}>
              {conflict ? "Save again" : "Save price"}
            </Button>
          </div>
        </div>
        <Table className="text-xs">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="h-8 text-2xs">Provider</TableHead>
              <TableHead className="h-8 text-2xs">Model</TableHead>
              {FIELDS.map(([k, label]) => (
                <TableHead key={k} className="h-8 text-right text-2xs">
                  {label}
                </TableHead>
              ))}
              <TableHead className="h-8 text-right text-2xs">Checked</TableHead>
              <TableHead className="h-8 w-8" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {overrides.map((p) => row(p, true))}
            {bundled.map((p) => row(p, false))}
          </TableBody>
        </Table>
      </DialogContent>
    </Dialog>
  );
}
