import { visibleText } from "@/lib/visible-text";

/** Said above code that holds characters nobody sees, or that turn the text around them. */
export function UnseenNote({ text }: { text: string }) {
  if (!visibleText(text).odd) return null;
  return (
    <p className="px-3 py-1 text-2xs font-medium text-status-failed" data-testid="unseen-note">
      This holds invisible characters, or ones that change the order of the text. It may not be what
      it looks like.
    </p>
  );
}
