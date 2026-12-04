import { EditionConfig } from "@agent-rishi/contracts";

/** Agent Rishi Solo (`docs/foundation.md`): checked against the contract when it loads. */
export const edition: EditionConfig = EditionConfig.parse({
  id: "solo",
  name: "Agent Rishi Solo",
  summary:
    "One person runs a whole company, technical and business work, with virtual agent teams.",
  releaseRepository: "sventkrtl/agent-rishi-solo-releases",
  automationTemplates: [
    {
      id: "solo-review",
      name: "Business priorities review",
      description: "Review the evidence and pick the next priorities for this project.",
      trigger: { type: "manual" },
      action: {
        type: "start_session",
        autonomy: "read_only",
        prompt:
          "Review the available project documents for business goals and open work. Report the top three priorities, evidence for each, and decisions that need the owner. Do not change files or contact anyone.",
      },
      guards: {},
      workKey: "edition:solo-review",
      starter: false,
      requiresGithub: false,
    },
  ],
  platforms: ["win32", "linux"],
});
