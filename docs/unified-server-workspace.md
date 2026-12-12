# Unified Server & Workspace Management — Contracts & Isolation Reference (v1.2)

> Status: **Phase 1 Contracts implemented** (`packages/contracts`). Database migrations, API routes, SSH/WSL runner adapters, and UI are deferred to Phases 2–8.

## 1. Separated Responsibilities

| Concept | Contract | Source of Truth | Responsibility |
|---|---|---|---|
| **Server Connection** | `ServerConnection` (`packages/contracts/src/server-connections.ts`) | Client-side Desktop registry (`~/.agent-rishi/desktop/servers.json`) + Desktop OS Keychain | Connects Desktop/UI to a Local, Remote HTTP, SSH-tunneled, or WSL2 Agent Rishi Server |
| **Execution Target** | `ExecutionTarget` (`packages/contracts/src/execution-targets.ts`) | Agent Rishi Server (`execution_targets` table in Phase 2) + Server Vault | Defines where a project's sessions run (`local`, `docker`, `wsl`, `ssh`) and what isolation guarantees apply |
| **Project Execution** | `ProjectExecution` (`packages/contracts/src/execution.ts`) | `projects` row (`targetId` authoritative; `backend` invariant-checked against `target.kind`) | Binds each project to its execution target and isolated workspace root |

## 2. Workspace Isolation Levels & Runtime Capability Detection

`WorkspaceIsolationLevel` (`packages/contracts/src/execution-targets.ts`) classifies isolation honestly without overstating guarantees:

- **`container_isolation`:** Docker container filesystem namespace + per-session volume. **Not full OS/VM isolation** — containers share the host kernel.
- **`os_sandbox`:** Kernel/OS-enforced filesystem sandbox (e.g. `bwrap` mount/user namespace on Linux/WSL, `sandbox-exec` on macOS, or a true Windows filesystem sandbox). Restricts both runner handlers and spawned shell/Bash processes to the project workspace root.
- **`user_acl`:** OS user/ACL boundary per project. **`chmod 700` alone is insufficient when multiple project sessions run under the same OS user**, because processes sharing a UID can still read each other's directories.
- **`app_guard_only`:** Application-level `realpath`/prefix checks in `fs.*`, `git.*`, and `pty.*` handlers only. **Must NEVER be represented as complete workspace isolation**, because a shell/Bash process can bypass application-level path checks.
- **`unsupported`:** Runtime sandbox capability detection (`RuntimeSandboxCapability`) determined the host/target lacks a supported OS-level filesystem sandbox mechanism.

### Windows Filesystem Isolation Note
On Windows (`win32`), **Restricted Token and Job Object alone must NOT be treated as filesystem sandbox enforcement**: they restrict process privileges/resources, not arbitrary filesystem reads unless paired with a true filesystem ACL/AppContainer boundary. When no filesystem sandbox is available on Windows, `RuntimeSandboxCapability` reports `status: "unsupported"` (or `isolationLevel: "app_guard_only"` with explicit limitations).

## 3. Execution Target Limitations Matrix

| Target | Link Transport | Isolation Level | Known Limitations |
|---|---|---|---|
| **Local** | Loopback WebSocket | `os_sandbox` (when host sandbox available) or `app_guard_only` / `unsupported` | Without an OS sandbox, shell commands share the user's filesystem permissions. On Windows, Restricted Token / Job Object alone do not isolate filesystem reads. |
| **Docker** | `docker exec -i` (`ExecLinkConfig`) | `container_isolation` | Shares host kernel (not VM/hypervisor isolation). Requires GitHub-backed repo cloning and Docker daemon availability. |
| **WSL** | `wsl.exe -d <distro> -- agent-rishi runner-link` | `os_sandbox` (if `bwrap` available in distro) or `user_acl` / `app_guard_only` | Available only when the Agent Rishi Server runs on Windows (`win32`). `chmod 700` alone does not isolate projects sharing the same Linux UID. |
| **SSH** | `ssh -T <host> agent-rishi runner-link` | `os_sandbox` / `user_acl` / `app_guard_only` | Requires `agent-rishi` CLI and `node` pre-installed on the remote host; isolation depends on remote OS user separation or remote sandbox tooling (`bwrap`). |
