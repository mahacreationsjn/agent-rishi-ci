/**
 * Parse JSON that may hold `//` and `/* *\/` comments and trailing commas, as hand-edited
 * settings files do. Anything inside strings is kept as it is. Returns undefined when the text
 * still isn't JSON. One pass: a repository can make its files as long as it likes.
 */
export function parseJsonc(text: string): unknown {
  const out: string[] = [];
  // A comma waits until what follows is known: before a closing bracket it is dropped.
  let comma = false;
  const push = (part: string, closes: boolean) => {
    if (comma && !closes) out.push(",");
    comma = false;
    out.push(part);
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      push(text.slice(start, i + 1), false);
      i += 1;
    } else if (ch === "/" && text[i + 1] === "/") {
      // A lone carriage return ends the line too, as in the parsers that read these files.
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i += 1;
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      if (/\s/.test(ch)) out.push(ch);
      else if (ch === ",") {
        push("", false);
        comma = true;
      } else push(ch, ch === "}" || ch === "]");
      i += 1;
    }
  }
  if (comma) out.push(",");
  try {
    return JSON.parse(out.join(""));
  } catch {
    return undefined;
  }
}
