import type { AnyServerTool } from "../../define";
import { createAutomation, updateAutomation } from "./automation-edit";
import { listAutomations, reportTriage, runAutomation, testAutomation } from "./automations";
import { createIssue, getIssue, listIssues, triageIssue } from "./github";
import { listProjectInbox, resolveInboxItem } from "./inbox";
import { messageOrchestrator, readProjectNotes, updateProjectNotes } from "./notes";
import { getPlanningRun, startPlanningRun } from "./planning";
import { answerQuestion } from "./questions";
import { handOffSession, requestReview } from "./second-opinion";
import { getSession } from "./session-detail";
import {
  buildHandoffBriefTool,
  listModelChoices,
  listSessions,
  messageSession,
  startSession,
  stopSession,
} from "./sessions";
import {
  cancelQueuedRun,
  getProjectStatus,
  listScheduledRuns,
  pauseAutomation,
  resumeAutomation,
  skipNextRun,
  whyWaiting,
} from "./status";
import { getTeamRun, listProjectTeams, startTeamRun } from "./teams";

/**
 * Project manager tools (§8.3, §8.4). `ask_user` is shared with agents (`../ask-user`) and
 * `get_pr_status` with agents (`../github`).
 */
export const pmTools: AnyServerTool[] = [
  getProjectStatus,
  whyWaiting,
  startPlanningRun,
  getPlanningRun,
  listProjectTeams,
  startTeamRun,
  getTeamRun,
  buildHandoffBriefTool,
  listModelChoices,
  listSessions,
  getSession,
  startSession,
  messageSession,
  stopSession,
  requestReview,
  handOffSession,
  answerQuestion,
  listProjectInbox,
  resolveInboxItem,
  listScheduledRuns,
  skipNextRun,
  pauseAutomation,
  resumeAutomation,
  cancelQueuedRun,
  messageOrchestrator,
  readProjectNotes,
  updateProjectNotes,
  listIssues,
  getIssue,
  triageIssue,
  createIssue,
  listAutomations,
  runAutomation,
  testAutomation,
  createAutomation,
  updateAutomation,
  reportTriage,
];
