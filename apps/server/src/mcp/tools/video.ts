import { GenerateVideoRequest, VideoStatusRequest } from "@agent-rishi/contracts";
import { defineTool, ToolError } from "../define";
import { currentTurn } from "../transcript";

export const generateVideo = defineTool({
  name: "generate_video",
  description:
    "Queue a video from a prompt. Save the job ID and check video_status later. Reuse the requestKey when retrying this clip.",
  roles: ["agent", "pm", "orchestrator"],
  scope: "session",
  input: GenerateVideoRequest,
  isAvailable: (services, caller) =>
    services.video.available(caller?.projectId ?? null) ||
    (!!caller?.sessionId && services.video.hasJobs(caller.sessionId)),
  handler: async (input, { services, sessionId }) => {
    if (services.vault.knownValues().some((value) => input.prompt.includes(value))) {
      throw new ToolError("A video prompt cannot contain a saved secret.");
    }
    let turn: ReturnType<typeof currentTurn> | null = null;
    try {
      turn = currentTurn(services, sessionId);
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
    }
    const session = services.sessionRepo.get(sessionId);
    if (session.role === "agent" && (session.autonomy === "read_only" || session.planMode)) {
      throw new ToolError(
        "No video is made: this session may not write files now (it is read-only, or planning).",
      );
    }
    return services.video.submit(session, input, turn);
  },
});

export const videoStatus = defineTool({
  name: "video_status",
  description:
    "Read the state of a video job in this session. When completed, use the returned workspace-relative MP4 path.",
  roles: ["agent", "pm", "orchestrator"],
  scope: "session",
  input: VideoStatusRequest,
  isAvailable: (services, caller) =>
    !!caller?.sessionId && services.video.hasJobs(caller.sessionId),
  handler: async ({ jobId, wakeWhenDone }, { services, sessionId }) =>
    services.video.status(sessionId, jobId, wakeWhenDone),
});
