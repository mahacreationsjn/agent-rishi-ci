import type {
  NetworkIsolationCapability,
  ProcessIsolationCapability,
  WorkspaceIsolationLevel,
} from "@agent-rishi/contracts";

/** What an execution target isolates, in words (project and settings pages). */
export const FILESYSTEM_LABELS: Record<WorkspaceIsolationLevel, string> = {
  container_isolation: "Container isolation",
  os_sandbox: "OS sandbox",
  user_acl: "User ACL",
  app_guard_only: "App guard only (not OS isolation)",
  unsupported: "Unsupported",
};

export const NETWORK_LABELS: Record<NetworkIsolationCapability["mode"], string> = {
  isolated: "Isolated",
  restricted: "Restricted",
  unrestricted: "Unrestricted",
  unsupported: "Unsupported",
};

export const PROCESS_LABELS: Record<ProcessIsolationCapability["level"], string> = {
  pid_namespace: "PID namespace",
  container_pid: "Container PID",
  shared_host: "Shared host",
  unsupported: "Unsupported",
};

/** Stands in until a target has been checked. */
export const NOT_CHECKED = "Not checked yet";
