import { readFile } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import type { Attachment, UserInput } from "@agent-rishi/contracts";
import type { RunnerPort } from "../services/runner-port";
import { RunnerWorkspaceFs } from "../services/workspace-fs/runner";

/**
 * Files attached to messages, for a runner with a disk of its own (`docs/remote-runners.md` §10).
 * Input handed to a runner names them by their path in this server's artifacts folder, which such
 * a runner doesn't have. The file is written to the runner first (`fs.write`, or chunk by chunk)
 * and the input names it there: `<runner home>/artifacts/<session>/…`.
 */
export function withRemoteAttachments(
  port: RunnerPort,
  opts: { artifactsDir: string; runnerHome: () => string | undefined },
): RunnerPort {
  const request: RunnerPort["request"] = async (command, timeoutMs) => {
    const { input, sessionId } = command as { input?: UserInput; sessionId?: string };
    if (!input?.attachments?.length || !sessionId) return port.request(command, timeoutMs);
    const sent = await sendFiles(port, sessionId, input, opts);
    return port.request({ ...command, input: sent } as typeof command, timeoutMs);
  };
  return { ...port, request };
}

async function sendFiles(
  port: RunnerPort,
  sessionId: string,
  input: UserInput,
  opts: { artifactsDir: string; runnerHome: () => string | undefined },
): Promise<UserInput> {
  const home = opts.runnerHome();
  if (!home) return input;
  const root = `${home}/artifacts/${sessionId}`;
  const files = new RunnerWorkspaceFs(port, root);
  const attachments: Attachment[] = [];
  for (const a of input.attachments) {
    const path = a.type === "file" ? a.path : a.source.type === "path" ? a.source.path : "";
    const name = storedName(opts.artifactsDir, sessionId, path);
    if (!name) {
      attachments.push(a);
      continue;
    }
    await files.writeFile(name, await readFile(path), { createDirs: true });
    const there = `${root}/${name}`;
    attachments.push(
      a.type === "file" ? { ...a, path: there } : { ...a, source: { type: "path", path: there } },
    );
  }
  return { ...input, attachments };
}

/**
 * The file's path in its artifacts folder, `/`-separated; null for anything but a file of this
 * session's or the shared folder: a message can name any path, and no other file leaves here.
 */
function storedName(artifactsDir: string, sessionId: string, path: string): string | null {
  if (!path) return null;
  const inside = relative(resolve(artifactsDir), path).split(sep);
  const [folder, ...rest] = inside;
  if (rest.length === 0 || (folder !== sessionId && folder !== "shared")) return null;
  return rest.join("/");
}
