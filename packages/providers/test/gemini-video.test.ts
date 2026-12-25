import { describe, expect, it, vi } from "vitest";
import { GeminiVideoEngine, VideoCredentialUnavailable } from "../src";

const clip = Buffer.from("xxxxftypisom");
const sample = (video: Record<string, string>) => ({
  id: "v1_job",
  status: "completed",
  steps: [{ type: "model_output", content: [{ type: "video", mime_type: "video/mp4", ...video }] }],
});
const request = {
  requestKey: "test",
  prompt: "A cat in a garden",
  aspectRatio: "9:16" as const,
  durationSeconds: 6,
  signal: new AbortController().signal,
  beforeSubmit: () => {},
};

describe("Gemini video", () => {
  it("reuses the Gemini key, persists its file ID and keeps the key off download redirects", async () => {
    const calls: { url: string; key: string | null; body: unknown }[] = [];
    const fetcher: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      calls.push({
        url,
        key: new Headers(init?.headers).get("x-goog-api-key"),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      });
      if (url.endsWith("/interactions")) {
        return Response.json(
          sample({
            uri: "https://generativelanguage.googleapis.com/v1beta/files/movie:download?alt=media",
          }),
        );
      }
      if (url.endsWith("/files/movie")) return Response.json({ state: "ACTIVE" });
      if (url.includes(":download"))
        return Response.redirect("https://storage.googleapis.com/videos/clip.mp4");
      return new Response(new Uint8Array(clip), { headers: { "content-type": "video/mp4" } });
    });
    const engine = new GeminiVideoEngine(async () => "test-key", fetcher);
    const configured = await engine.detect();
    expect(fetcher).not.toHaveBeenCalled();
    if (!configured.available) throw new Error("Expected a configured adapter");
    const submitted = await engine.generate({ ...request, credentialId: configured.credentialId });
    expect(submitted).toEqual({ state: "accepted", reference: "v1_job/movie" });
    expect(calls[0]).toMatchObject({
      key: "test-key",
      body: {
        model: "gemini-omni-1.2-flash",
        input: request.prompt,
        response_format: { type: "video", delivery: "uri", aspect_ratio: "9:16", duration: "6s" },
      },
    });
    expect(await engine.status("v1_job/movie", configured.credentialId, request.signal)).toEqual({
      state: "ready",
      bytes: clip,
    });
    expect(calls.at(-1)).toMatchObject({
      url: "https://storage.googleapis.com/videos/clip.mp4",
      key: null,
    });
  });

  it("can read the stored interaction and blocks a job from using a changed credential", async () => {
    let key = "first-key";
    const fetcher: typeof fetch = vi.fn(async () =>
      Response.json(sample({ data: clip.toString("base64") })),
    );
    const engine = new GeminiVideoEngine(async () => key, fetcher);
    const configured = await engine.detect();
    if (!configured.available) throw new Error("Expected a configured adapter");
    key = "second-key";
    await expect(
      engine.status("v1_job", configured.credentialId, request.signal),
    ).rejects.toBeInstanceOf(VideoCredentialUnavailable);
    expect(fetcher).not.toHaveBeenCalled();
    key = "first-key";
    expect(await engine.status("v1_job", configured.credentialId, request.signal)).toEqual({
      state: "ready",
      bytes: clip,
    });
    expect(fetcher).toHaveBeenCalledWith(
      "https://generativelanguage.googleapis.com/v1beta/interactions/v1_job",
      expect.anything(),
    );
  });

  it("refuses to follow a download off Google's allowed origins", async () => {
    const fetcher: typeof fetch = vi.fn(async (url) =>
      String(url).endsWith("/files/movie")
        ? Response.json({ state: "ACTIVE" })
        : Response.redirect("https://example.test/secret"),
    );
    const engine = new GeminiVideoEngine(async () => "first-key", fetcher);
    const configured = await engine.detect();
    if (!configured.available) throw new Error("Expected a configured adapter");
    await expect(
      engine.status("v1_job/movie", configured.credentialId, request.signal),
    ).rejects.toThrow(/untrusted video location/);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("says what a job used that ends without a usable video", async () => {
    const usage = { total_output_tokens: 1234 };
    const answer = async (interaction: object, file: object = {}) => {
      const engine = new GeminiVideoEngine(
        async () => "test-key",
        async (input) => Response.json(String(input).includes("/files/") ? file : interaction),
      );
      const configured = await engine.detect();
      if (!configured.available) throw new Error("Expected a configured adapter");
      return engine.status("v1_job", configured.credentialId, request.signal);
    };
    for (const status of ["failed", "incomplete", "cancelled"]) {
      expect(await answer({ id: "v1_job", status, usage })).toMatchObject({ outputTokens: 1234 });
      // Nothing says that it cost anything.
      expect(await answer({ id: "v1_job", status })).not.toHaveProperty("produced");
    }
    const made = { state: "failed", produced: true };
    expect(await answer({ id: "v1_job", status: "completed" })).toMatchObject(made);
    const uri = "https://generativelanguage.googleapis.com/v1beta/files/movie:download?alt=media";
    expect(await answer({ ...sample({ uri }), usage }, { state: "FAILED" })).toMatchObject({
      ...made,
      outputTokens: 1234,
    });
  });
});
