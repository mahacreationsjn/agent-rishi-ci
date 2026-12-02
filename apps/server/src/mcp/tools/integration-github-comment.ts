import { GITHUB_COMMENT_REQUEST_TOOL, RequestGithubComment } from "@agent-rishi/contracts";
import {
  githubCommentAccess,
  requestGithubComment,
} from "../../services/integrations/github-comment";
import { defineTool } from "../define";

export const integrationRequestGithubComment = defineTool({
  name: GITHUB_COMMENT_REQUEST_TOOL,
  description:
    "Ask the owner to approve the exact text of a GitHub issue comment. A repeated request returns the existing outcome. The owner sends it from the Inbox.",
  roles: ["pm"],
  scope: "session",
  integrationActionKind: "outbound-message",
  input: RequestGithubComment,
  isAvailable: (services, caller) =>
    Boolean(caller && githubCommentAccess(services, caller.sessionId, caller.projectId)),
  handler: async (input, { services, signal, sessionId, projectId }) => {
    signal.throwIfAborted();
    return requestGithubComment(services, sessionId, projectId, input);
  },
});
