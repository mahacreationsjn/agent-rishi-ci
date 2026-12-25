import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/**
 * Call `onLine` for each line of `stream`, ended by `\n` only. `readline` also ends one at U+2028
 * and U+2029, which JSON strings may hold as they are: a message with one would come in pieces.
 */
export function readLines(stream: Readable, onLine: (line: string) => void): void {
  const decoder = new StringDecoder("utf8");
  // A long line's parts, joined once it is whole.
  let parts: string[] = [];
  const take = (text: string) => {
    let from = 0;
    for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n", from)) {
      parts.push(text.slice(from, end));
      const line = parts.join("");
      parts = [];
      from = end + 1;
      onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
    if (from < text.length) parts.push(text.slice(from));
  };
  stream.on("data", (chunk: Buffer | string) =>
    take(typeof chunk === "string" ? chunk : decoder.write(chunk)),
  );
  stream.on("end", () => {
    take(decoder.end());
    if (parts.length) take("\n");
  });
}
