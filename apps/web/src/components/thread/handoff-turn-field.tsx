import { rolledBackTurns, type Session } from "@agent-rishi/contracts";
import { useMemo } from "react";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { type TranscriptState, threadItems } from "@/lib/transcript/reducer";
import { useTranscriptsStore } from "@/stores/transcripts";

const LATEST = "latest";
const LABEL_MAX = 70;

/** The earlier turns a handoff can start from, newest first, named by the message that began each. */
export function handoffTurns(
  state: TranscriptState | undefined,
  session: Session,
): Array<{ id: string; label: string }> {
  const threadId = state?.rootThreadId ?? session.rootThreadId;
  if (!state || !threadId) return [];
  const gone = rolledBackTurns(session);
  const line = (state.threads[threadId]?.turnIds ?? []).filter((id) => !gone.has(id));
  const said = new Map<string, string>();
  for (const { item, turnId } of threadItems(state, threadId)) {
    if (item.kind !== "user_message" || said.has(turnId)) continue;
    const text = item.input.text.trim().split("\n")[0] ?? "";
    said.set(turnId, text.length > LABEL_MAX ? `${text.slice(0, LABEL_MAX - 1)}…` : text);
  }
  return line
    .slice(0, -1)
    .filter((id) => state.turns[id]?.status !== "running")
    .map((id) => ({ id, label: said.get(id) ? `After “${said.get(id)}”` : "After a turn" }))
    .reverse();
}

/** "Continue from": the latest moment, or the end of an earlier turn on screen (§9). */
export function HandoffTurnField({
  session,
  value,
  onChange,
  disabled,
}: {
  session: Session;
  value: string | null;
  onChange: (turnId: string | null) => void;
  disabled: boolean;
}) {
  const state = useTranscriptsStore((s) => s.byId[session.id]);
  const turns = useMemo(() => handoffTurns(state, session), [state, session]);
  if (turns.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor="handoff-turn">Continue from</Label>
      <Select
        value={value ?? LATEST}
        onValueChange={(next) => onChange(next === LATEST ? null : next)}
        disabled={disabled}
      >
        <SelectTrigger id="handoff-turn" className="w-full min-w-0">
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="max-w-[min(28rem,90vw)]">
          <SelectItem value={LATEST}>Where it is now</SelectItem>
          {turns.map((t) => (
            <SelectItem key={t.id} value={t.id}>
              {t.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
