/**
 * `text` between `<tag>` and `</tag>` in a brief. Whoever wrote it can't end the block, and go on
 * outside it as if Agent Rishi did: the tag is taken out of the text.
 */
export function block(tag: string, text: string): string {
  const own = new RegExp(`<\\s*/?\\s*${tag}\\s*/?\\s*>`, "gi");
  let inner = text;
  // Again while there is one: taking one out can put another together.
  for (let at = inner.search(own); at !== -1; at = inner.search(own))
    inner = inner.replace(own, "");
  return [`<${tag}>`, inner, `</${tag}>`].join("\n");
}
