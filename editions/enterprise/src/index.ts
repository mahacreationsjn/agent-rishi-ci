import { EditionConfig } from "@agent-rishi/contracts";

/** Agent Rishi Enterprise (`docs/foundation.md`): checked against the contract when it loads. */
export const edition: EditionConfig = EditionConfig.parse({
  id: "enterprise",
  name: "Agent Rishi Enterprise",
  summary:
    "In a company, each department head builds and runs their own virtual agent team for technical and development work, with the models the company allows.",
  releaseRepository: "sventkrtl/agent-rishi-enterprise-releases",
  automationTemplates: [
    {
      id: "enterprise-review",
      name: "Department delivery review",
      description: "Review delivery risks and prepare a handoff for the department lead.",
      trigger: { type: "manual" },
      action: {
        type: "start_session",
        autonomy: "read_only",
        prompt:
          "Review the available project materials for delivery commitments, unresolved risks, and handoffs. Report owners where recorded, evidence, and decisions requiring the department lead. Do not change files or contact anyone.",
      },
      guards: {},
      workKey: "edition:enterprise-review",
      starter: false,
      requiresGithub: false,
    },
  ],
  managedModelProfile: { directory: "/etc/agent-rishi", name: "department" },
  platforms: ["linux"],
});
