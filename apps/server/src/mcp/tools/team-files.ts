import { createHash } from "node:crypto";
import { classifyWrite, WorkspaceFsError } from "@agent-rishi/providers";
import { z } from "zod";
import { assertNotSecret } from "../../services/secret-files";
import { defineTool, ToolError } from "../define";

const MAX_BYTES = 256 * 1024;
const path = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) =>
      !/^(?:[a-z]:|[\\/])/i.test(value) &&
      !value.split(/[\\/]/).some((part) => /^(?:\.env(?:\.|$)|\.git$|\.ssh$)/i.test(part)),
    "Use a relative code path in your assigned worktree",
  );
const checksum = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const activeWrites = new Set<string>();

/**
 * What an edit asks the user about (Agent Rishi's own project files, an agent's settings, secrets)
 * isn't written here, where nobody is asked.
 */
function assertOrdinary(file: string, cwd: string): void {
  const risk = classifyWrite(file, { cwd });
  if (risk.risky) throw new ToolError(`Not written: ${risk.reason}. Ask the user to change it.`);
}

export const teamReadFile = defineTool({
  name: "team_read_file",
  description: "Read a UTF-8 file and its SHA-256 from your team worktree before editing it.",
  roles: ["agent"],
  scope: "session",
  input: z.object({ path }),
  handler: async (input, { services, sessionId }) => {
    const session = services.sessionRepo.get(sessionId);
    if (!session.worktreePath || session.worktreePath !== session.cwd)
      throw new ToolError("The team worktree is unavailable");
    const { bytes, realPath } = await services.workspaceFs(session).readFile(input.path, MAX_BYTES);
    if (!path.safeParse(realPath).success) throw new ToolError("The resolved path is protected");
    assertNotSecret({ paths: [input.path, realPath], names: [] }, undefined);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (services.vault.knownValues().some((value) => text.includes(value))) {
      throw new ToolError("A Vault value was found in the file");
    }
    return { text, sha256: checksum(bytes) };
  },
});

export const teamWriteFile = defineTool({
  name: "team_write_file",
  description:
    "Create or replace a UTF-8 code file in your assigned worktree. Pass the SHA-256 from team_read_file to replace that exact revision, or null to create a file.",
  roles: ["agent"],
  scope: "session",
  input: z.object({
    path,
    text: z.string().max(MAX_BYTES),
    expectedSha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
  }),
  handler: async (input, { services, sessionId }) => {
    const session = services.sessionRepo.get(sessionId);
    if (!session.worktreePath || session.worktreePath !== session.cwd)
      throw new ToolError("The team worktree is unavailable");
    if (activeWrites.has(sessionId))
      throw new ToolError("Another write is in progress in this worktree");
    activeWrites.add(sessionId);
    try {
      const bytes = Buffer.from(input.text, "utf8");
      if (bytes.length > MAX_BYTES) throw new ToolError("The file is larger than 256 KiB");
      if (services.vault.knownValues().some((value) => input.text.includes(value))) {
        throw new ToolError("A Vault value was found in the proposed content");
      }
      assertOrdinary(input.path, session.cwd);
      const fs = services.workspaceFs(session);
      let before: string | null = null;
      try {
        const current = await fs.readFile(input.path, MAX_BYTES);
        if (!path.safeParse(current.realPath).success)
          throw new ToolError("The resolved path is protected");
        assertOrdinary(current.realPath, session.cwd);
        before = checksum(current.bytes);
      } catch (error) {
        if (!(error instanceof WorkspaceFsError) || error.code !== "not_found") throw error;
      }
      if (before !== input.expectedSha256)
        throw new ToolError("The file changed. Read its current revision first");
      if (!services.teams.permitsSession(services.sessionRepo.get(session.id)))
        throw new ToolError("The team step is inactive");
      await fs.writeFile(input.path, bytes, { createDirs: before === null });
      return { path: input.path, sha256: checksum(bytes) };
    } finally {
      activeWrites.delete(sessionId);
    }
  },
});
