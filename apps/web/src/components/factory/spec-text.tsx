import { useState } from "react";
import { Markdown } from "@/components/thread/markdown";
import { Button } from "@/components/ui/button";
import { visibleText } from "@/lib/visible-text";

/**
 * Markdown that renders to nothing, or to other than what it says: HTML (its comments above all) and
 * link definitions. The agents that build from a spec are given its source.
 */
const HIDES = /<[!/?a-z]|^[ \t]{0,3}\[[^\]\n]+\]:/im;

/**
 * A spec, or another agent's notes, that the user approves. As Markdown when that shows all of it;
 * as written when it doesn't.
 */
export function SpecText({ children: text }: { children: string }) {
  const { text: plain, odd } = visibleText(text);
  const hides = odd || HIDES.test(text);
  const [source, setSource] = useState(hides);
  return (
    <div>
      {hides && (
        <p className="mb-2 text-2xs text-status-waiting" data-testid="spec-hides">
          Parts of this don't show when it is formatted, so it is here as written. The agents get it
          this way.
        </p>
      )}
      {source ? (
        <pre
          className="font-mono text-2xs whitespace-pre-wrap break-words"
          data-testid="spec-source"
        >
          {plain}
        </pre>
      ) : (
        <Markdown>{text}</Markdown>
      )}
      <Button
        size="xs"
        variant="link"
        className="mt-1 h-auto px-0 text-2xs"
        onClick={() => setSource((v) => !v)}
      >
        {source ? "Show formatted" : "Show as written"}
      </Button>
    </div>
  );
}
