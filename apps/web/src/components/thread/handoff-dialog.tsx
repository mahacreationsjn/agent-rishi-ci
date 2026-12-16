import {
  HANDOFF_BRIEF_MAX,
  HANDOFF_NOTE_MAX,
  type HandoffPreviewResponse,
  type ProviderInfo,
  type Session,
  type SetupCheck,
} from "@agent-rishi/contracts";
import { useMutation } from "@tanstack/react-query";
import { ArrowRightLeft, Loader2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import {
  type Availability,
  lowerFirst,
  type ModelChoice,
  providerAvailability,
} from "@/components/composer/model-picker/logic";
import { ModelPicker } from "@/components/composer/model-picker/model-picker";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useClient } from "@/lib/api";
import { useRecheckSetup, useSession, useSetupStatus, useSnapshotData } from "@/lib/queries";
import { useHandoffBlocked, useHandoffSession } from "@/lib/session-actions";
import { useUiStore } from "@/stores/ui";
import { HandoffTurnField } from "./handoff-turn-field";

/**
 * The provider and model a handoff starts with: the one asked for, else the first other
 * provider that can run (handing off is mostly about switching, often because this provider hit
 * its limit), else the session's own. Availability comes from the setup `checks`; before they
 * load every provider counts as ready. The same provider keeps the session's model and effort;
 * another starts from its defaults.
 */
export function initialHandoffChoice(
  session: Session,
  providers: readonly ProviderInfo[],
  asked: string | null,
  checks?: readonly SetupCheck[],
): ModelChoice {
  const provider =
    (asked && providers.some((p) => p.id === asked) ? asked : null) ??
    providers.find((p) => p.id !== session.provider && providerAvailability(p.id, checks).ready)
      ?.id ??
    session.provider;
  return provider === session.provider
    ? { provider, model: session.model, effort: session.effort }
    : { provider, model: null, effort: null };
}

/**
 * Why `target` can't continue this session, or null when it can: it must be able to start
 * (`availability`, from the setup checks), and take this session's permissions (the server
 * refuses the same, §9): read-only needs native enforcement, and a session still planning needs
 * plan mode. Read from `ProviderCapabilities`, never the provider's name.
 */
export function handoffTargetProblem(
  session: Session,
  target: ProviderInfo | undefined,
  availability?: Availability,
) {
  if (!target) return null;
  if (availability && !availability.ready) {
    return `${target.displayName} can't start sessions: ${lowerFirst(availability.reason ?? "Not ready")}.`;
  }
  if (session.autonomy === "read_only" && !target.capabilities.readOnly) {
    return `${target.displayName} can't run read-only sessions. Change this session's permissions first.`;
  }
  if (session.planMode && !target.capabilities.planMode) {
    return `${target.displayName} has no plan mode, and this session is still planning. Approve or leave its plan first.`;
  }
  return null;
}

/**
 * "Hand off" (§9): continue a session in a new one, on any provider. Opened from the thread
 * header's ⋯ menu, the command palette or another provider's tile in the session's model
 * picker (`useUiStore().handoff`).
 */
export function HandoffDialog() {
  const target = useUiStore((s) => s.handoff);
  const setHandoff = useUiStore((s) => s.setHandoff);
  const session = useSession(target?.sessionId);
  const open = Boolean(target && session);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && setHandoff(null)}>
      {target && session && (
        <HandoffForm
          key={`${session.id}:${target.provider ?? ""}`}
          session={session}
          asked={target.provider}
          onDone={() => setHandoff(null)}
        />
      )}
    </Dialog>
  );
}

function HandoffForm({
  session,
  asked,
  onDone,
}: {
  session: Session;
  asked: string | null;
  onDone: () => void;
}) {
  const providers = useSnapshotData((s) => s.runner.providers, []);
  const checks = useSetupStatus({ staleTime: 60_000 }).data?.checks;
  // Until the user picks, the default follows the setup checks as they arrive.
  const [picked, setPicked] = useState<ModelChoice | null>(null);
  const choice = picked ?? initialHandoffChoice(session, providers, asked, checks);
  const [note, setNote] = useState("");
  const [turnId, setTurnId] = useState<string | null>(null);
  // The brief once it was previewed: what the form says goes into it, so the form closes.
  const [brief, setBrief] = useState<HandoffPreviewResponse | null>(null);
  const client = useClient();
  const handoff = useHandoffSession(session);
  const blocked = useHandoffBlocked(session, turnId !== null);
  const recheck = useRecheckSetup();
  const target = providers.find((p) => p.id === choice.provider);
  const name = target?.displayName ?? choice.provider;
  const availability = providerAvailability(choice.provider, checks);
  const problem = blocked ?? handoffTargetProblem(session, target, availability);
  const from = { ...(turnId ? { turnId } : {}), ...(note.trim() ? { note: note.trim() } : {}) };
  const preview = useMutation({
    mutationFn: () => client.previewHandoff(session.id, from),
    onSuccess: setBrief,
    onError: (e) => toast.error("Couldn't write the brief", { description: e.message }),
  });
  const busy = handoff.isPending || preview.isPending;
  const submit = () => {
    if (problem || busy || brief?.brief.trim() === "") return;
    handoff.mutate(
      {
        provider: choice.provider,
        ...(choice.model ? { model: choice.model } : {}),
        ...(choice.effort ? { effort: choice.effort } : {}),
        ...from,
        ...(brief ? { brief: brief.brief.trim(), briefTurns: brief.turns } : {}),
      },
      { onSuccess: onDone },
    );
  };

  return (
    <DialogContent className="sm:max-w-lg" data-testid="handoff-dialog">
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <ArrowRightLeft className="size-4 text-muted-foreground" /> Hand off this session
        </DialogTitle>
        <DialogDescription>
          Continue the work in a new session, on any provider. It starts from this session's code (a
          new branch with its uncommitted changes) and a brief of what was done. The conversation
          itself isn't copied, and this session stays as it is.
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <Label>Continue with</Label>
          <div className="w-fit rounded-lg border border-border px-1 py-0.5">
            <ModelPicker
              providers={providers}
              projectId={session.projectId}
              value={choice}
              onChange={setPicked}
              disabled={busy}
            />
          </div>
        </div>
        {brief === null && (
          <HandoffTurnField session={session} value={turnId} onChange={setTurnId} disabled={busy} />
        )}
        {brief !== null ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="handoff-brief">The brief it starts with</Label>
              <Button variant="ghost" size="xs" disabled={busy} onClick={() => setBrief(null)}>
                Discard and go back
              </Button>
            </div>
            <Textarea
              id="handoff-brief"
              value={brief.brief}
              maxLength={HANDOFF_BRIEF_MAX}
              className="h-72 max-h-[45vh] resize-none font-mono text-[12px] leading-relaxed"
              disabled={handoff.isPending}
              onChange={(e) => setBrief({ ...brief, brief: e.target.value })}
            />
            <p className="text-2xs text-muted-foreground">
              Sent as you leave it, as the new session's first message.
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="handoff-note">
              What should it do next?{" "}
              <span className="font-normal text-muted-foreground">Optional</span>
            </Label>
            <Textarea
              id="handoff-note"
              value={note}
              maxLength={HANDOFF_NOTE_MAX}
              rows={3}
              placeholder="Continue where it left off"
              disabled={busy}
              onChange={(e) => setNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  submit();
                }
              }}
            />
            <Button
              variant="outline"
              size="xs"
              className="w-fit"
              disabled={blocked !== null || busy}
              onClick={() => preview.mutate()}
            >
              Preview and edit the brief
            </Button>
          </div>
        )}
        {problem && (
          <p className="text-xs text-status-waiting" role="status">
            {problem}
          </p>
        )}
        {target && !blocked && !availability.ready && (
          <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
            <span>
              {availability.command ? (
                <>
                  Run{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono">
                    {availability.command}
                  </code>{" "}
                  in a terminal, then check again.
                </>
              ) : (
                "Set it up, then check again."
              )}
            </span>
            <Button
              variant="outline"
              size="xs"
              disabled={recheck.isPending}
              onClick={() => recheck.mutate()}
            >
              {recheck.isPending ? "Checking…" : "Check again"}
            </Button>
          </div>
        )}
        {(preview.isPending || (handoff.isPending && !brief)) && (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
            Writing the handoff brief… This can take a few seconds.
          </p>
        )}
      </div>
      <DialogFooter>
        <Button variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button onClick={submit} disabled={problem !== null || busy || brief?.brief.trim() === ""}>
          {handoff.isPending && <Loader2 className="animate-spin" aria-hidden />}
          Continue in new {name} session
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
