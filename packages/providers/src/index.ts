/** @agent-rishi/providers: provider adapters behind the normalized `ProviderAdapter` interface (§7.1). */
export * from "./acp";
export * from "./adapter";
export * from "./antigravity";
export { ApprovalBroker, type ItemCtx } from "./approvals";
export * from "./async-queue";
export * from "./claude";
export * from "./cli-update";
export * from "./codex";
export * from "./connection-launch";
export { ConnectionLevels, connectionLevel } from "./connection-level";
export * from "./cursor";
export { FakeProvider, type FakeProviderOptions } from "./fake/adapter";
export { FakeSession } from "./fake/session";
export * from "./gemini";
export * from "./image";
export * from "./media/engines";
export * from "./media/gemini-video";
export * from "./media/video";
export { ModelCatalog } from "./models";
export * from "./opencode";
export { isInWorkspace, isSecretPath, type PathContext } from "./policy/paths";
export { isProviderLoginFile } from "./policy/provider-logins";
export { readOnlyCommandDenial } from "./policy/read-only";
export {
  classifyCommand,
  classifyFetch,
  classifyRead,
  classifyWrite,
  type RiskAssessment,
  type RiskContext,
} from "./policy/risk";
export * from "./registry";
export * from "./replay";
export {
  clearSandboxMark,
  isWatchedSetting,
  type MarkedCheckout,
  markedCheckout,
  osSandboxProblem,
  type SandboxSpec,
  sandboxedCommand,
  settingEntry,
} from "./sandbox";
export { agentEnv } from "./util/agent-env";
export { brokenInstallMessage } from "./util/detect-exe";
export { type DiskStat, DiskWorkspace } from "./util/disk-workspace";
export { type DurableWriteOptions, writeFileDurably } from "./util/durable-file";
export {
  isElectronRuntime,
  ownNodeEnv,
  ownNodePath,
  type ResolvedCommand,
  resolveExecutable,
  scriptRuntime,
} from "./util/exec";
export { gitFolders, hasGitFolder } from "./util/git-head";
export { gitTrustArgs, trustGitFolders } from "./util/git-trust";
export { acquireInstallLock, type InstallLockOptions } from "./util/install-lock";
export { type KnownLocationOptions, knownLocations } from "./util/known-locations";
export {
  clearExecutableCache,
  type ExecutableLookup,
  findExecutable,
  type LocateOptions,
  quickLocate,
  runsVersion,
  type Validation,
} from "./util/locate";
export {
  askServer,
  isProofNonce,
  LOCK_PROOF_PATH,
  lockProof,
  provesLock,
  type ServerAnswer,
  serverProof,
} from "./util/lock-proof";
export { resolveNpm } from "./util/npm";
export { npmFailure, type RunNpmOptions, runNpm } from "./util/npm-run";
export type { PendingFile } from "./util/pending-file";
export { copyRealFile, openRealFile, readRealFile } from "./util/real-file";
export {
  defaultShell,
  quoteForShell,
  type ShellSyntax,
  shellCommandLine,
  shellSyntax,
} from "./util/shell-command";
export { inspectFile, shimTarget } from "./util/shim";
export {
  expandWindowsVars,
  parseRegQuery,
  type RefreshPathOptions,
  type RegistryPathReader,
  refreshProcessPath,
} from "./util/system-path";
export { guardUpgrades } from "./util/upgrade-guard";
export { uploadCopy } from "./util/upload-copy";
export { windowsPowerShell, windowsTool } from "./util/windows-tool";
export {
  assertWorkspaceReadable,
  assertWorkspaceWritable,
  isAgentRishiCredentialFile,
  isInsidePath,
  isRunnerState,
  lexicalTarget,
  platformPath,
  WorkspaceFsError,
  workspaceRelative,
  workspaceRoot,
  workspaceTarget,
} from "./util/workspace-guard";
export type { OneShotAnswer, OneShotRequest, UtilityModel } from "./utility";
export { OneShotError } from "./utility";
