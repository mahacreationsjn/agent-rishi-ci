import { StringDecoder } from "node:string_decoder";

/** An answer this long without a name has none that Agent Rishi waits for. */
const MAX_CHARS = 4 * 1024 * 1024;

/** The model a piece of an API's answer names: at the top, or in the Responses API's `response`. */
function named(json: string): string | null {
  try {
    const value = JSON.parse(json) as { model?: unknown; response?: { model?: unknown } } | null;
    const name = value?.model ?? value?.response?.model;
    return typeof name === "string" && name ? name : null;
  } catch {
    return null;
  }
}

/**
 * Reads the model's name out of an API's answer as it passes by, whole or streamed (server-sent
 * events), and keeps nothing else. `found` is called once per answer: null when it names none.
 */
export function answerModelReader(
  contentType: string,
  found: (model: string | null) => void,
): { push(chunk: Buffer): void; end(): void } {
  const streamed = contentType.includes("text/event-stream");
  const decoder = new StringDecoder("utf8");
  let text = "";
  let done = false;
  const finish = (model: string | null) => {
    if (done) return;
    done = true;
    text = "";
    found(model);
  };
  const event = (line: string) => (line.startsWith("data:") ? named(line.slice(5)) : null);
  return {
    push(chunk) {
      if (done) return;
      text += decoder.write(chunk);
      for (let at = text.indexOf("\n"); streamed && at !== -1; at = text.indexOf("\n")) {
        const model = event(text.slice(0, at));
        if (model) return finish(model);
        text = text.slice(at + 1);
      }
      if (text.length > MAX_CHARS) finish(null);
    },
    end: () => finish(streamed ? event(text) : named(text)),
  };
}
