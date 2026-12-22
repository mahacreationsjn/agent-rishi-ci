import { describe, expect, it } from "vitest";
import { readBody } from "../src/mcp/proxy";

/** A request body without a length is read only as far as the limit. */
function endless(chunk: number) {
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      sent += chunk;
      controller.enqueue(new Uint8Array(chunk));
    },
  });
  const request = new Request("http://localhost/mcp", {
    method: "POST",
    body,
    duplex: "half",
  } as RequestInit);
  return { request, sent: () => sent };
}

describe("readBody", () => {
  it("stops reading once the body is over the limit", async () => {
    const { request, sent } = endless(1024);
    expect(await readBody(request, 10 * 1024)).toBeNull();
    expect(sent()).toBeLessThan(20 * 1024);
  });

  it("returns a body within it, and an empty one", async () => {
    const post = (body?: string) => new Request("http://localhost/mcp", { method: "POST", body });
    expect((await readBody(post("hello"), 5))?.toString()).toBe("hello");
    expect(await readBody(post("hello!"), 5)).toBeNull();
    expect(await readBody(post(), 5)).toHaveLength(0);
  });
});
