import { describe, expect, it } from "vitest";
import { EventEnvelope, GenerateVideoRequest, Settings, VideoJobStatus } from "../src";

const jobId = "77777777-fb7a-4acc-8ddc-fc7e775c6712";

describe("video contracts", () => {
  it("loads older settings with generation off and validates ordered choices", () => {
    expect(Settings.parse({}).videoGeneration).toEqual({
      mode: "off",
      connections: ["gemini"],
      projects: {},
    });
    expect(
      Settings.safeParse({
        videoGeneration: {
          mode: "auto",
          connections: ["gemini", "gemini"],
        },
      }).success,
    ).toBe(false);
  });

  it("round-trips a provider-free request, receipt and usage event", () => {
    expect(GenerateVideoRequest.parse({ requestKey: "clip", prompt: " A cat walks. " })).toEqual({
      requestKey: "clip",
      prompt: "A cat walks.",
      durationSeconds: 6,
      aspectRatio: "16:9",
    });
    expect(
      GenerateVideoRequest.safeParse({
        requestKey: "clip",
        prompt: "A cat walks.",
        provider: "gemini",
      }).success,
    ).toBe(false);
    const status = { jobId, state: "completed", artifactId: jobId, cancelAvailable: false };
    expect(VideoJobStatus.parse(JSON.parse(JSON.stringify(status)))).toEqual(status);
    const event = {
      seq: 1,
      type: "usage.video.recorded",
      sessionId: "s1",
      ts: "2026-12-02T00:00:00.000Z",
      payload: {
        jobId,
        threadId: "t1",
        connection: "gemini",
        model: "gemini-omni-1.2-flash",
        submittedAt: "2026-12-01T23:00:00.000Z",
        outputTokens: 34752,
      },
    };
    expect(EventEnvelope.parse(JSON.parse(JSON.stringify(event)))).toEqual(event);
  });
});
