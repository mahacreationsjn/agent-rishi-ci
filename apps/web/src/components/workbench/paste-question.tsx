import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { visibleText } from "@/lib/visible-text";

/** Shows pasted lines before a shell that would run each of them at once gets them. */
export function PasteQuestion({
  text,
  onAnswer,
}: {
  text: string | null;
  onAnswer: (paste: boolean) => void;
}) {
  if (text === null) return null;
  return (
    <AlertDialog open onOpenChange={(open) => !open && onAnswer(false)}>
      <AlertDialogContent className="sm:max-w-xl" data-testid="paste-question">
        <AlertDialogHeader>
          <AlertDialogTitle>Paste and run?</AlertDialogTitle>
          <AlertDialogDescription>
            This terminal runs each line as it arrives, without waiting for Enter.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <pre className="max-h-64 overflow-auto rounded-lg border border-border bg-surface px-3 py-2 font-mono text-2xs whitespace-pre-wrap break-all scroll-thin">
          {visibleText(text).text}
        </pre>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => onAnswer(true)}>Paste and run</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
