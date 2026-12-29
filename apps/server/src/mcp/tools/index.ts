import type { AnyServerTool } from "../define";
import { askUser } from "./ask-user";
import {
  browserClick,
  browserEvaluate,
  browserHistory,
  browserLogs,
  browserNavigate,
  browserOpenDevServer,
  browserPress,
  browserSnapshot,
  browserTabs,
  browserType,
  browserWait,
} from "./browser";
import { browserDialog } from "./browser-dialog";
import { browserMouse } from "./browser-mouse";
import { browserScreenshot } from "./browser-screenshot";
import { browserSelect } from "./browser-select";
import { browserUpload } from "./browser-upload";
import { factoryTools } from "./factory";
import { finish } from "./finish";
import { generateImage } from "./generate-image";
import { githubTools } from "./github";
import { integrationRequestGithubComment } from "./integration-github-comment";
import { integrationReadGithubIssue } from "./integration-github-issues";
import { memoryTools } from "./memory";
import { orchestratorTools } from "./orchestrator";
import { pmTools } from "./pm";
import { reportProgress } from "./report-progress";
import { shareToChat } from "./share-to-chat";
import { suggestFollowups } from "./suggest-followups";
import { teamReadFile, teamWriteFile } from "./team-files";
import { generateVideo, videoStatus } from "./video";
import { wakeupTools } from "./wakeups";

/** Every Agent Rishi tool, in the order agents see them. Add new tools here (one file each). */
export const allTools: AnyServerTool[] = [
  reportProgress,
  askUser,
  shareToChat,
  suggestFollowups,
  finish,
  browserNavigate,
  browserSnapshot,
  browserClick,
  browserType,
  browserPress,
  browserMouse,
  browserSelect,
  browserUpload,
  browserDialog,
  browserScreenshot,
  browserLogs,
  browserWait,
  browserEvaluate,
  browserOpenDevServer,
  browserTabs,
  browserHistory,
  generateImage,
  generateVideo,
  videoStatus,
  teamReadFile,
  teamWriteFile,
  integrationReadGithubIssue,
  integrationRequestGithubComment,
  ...orchestratorTools,
  ...pmTools,
  ...wakeupTools,
  ...memoryTools,
  ...githubTools,
  ...factoryTools,
];
