import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type CallToolResult, CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

const ENDPOINT = "https://api.githubcopilot.com/mcp/";
const TIMEOUT_MS = 15_000;

export interface GithubMcpAccess {
  token: string;
  signal: AbortSignal;
  active: () => boolean;
}

export function githubTextResult(result: CallToolResult): unknown {
  const block = result.content.find((item) => item.type === "text");
  if (block?.type !== "text" || block.text.length > 256_000) return undefined;
  try {
    return JSON.parse(block.text);
  } catch {
    return undefined;
  }
}

/** A server-side MCP call to the fixed endpoint. A write gets at most one transport handoff. */
export async function callGithubMcp(
  access: GithubMcpAccess,
  name: "issue_read" | "add_issue_comment",
  args: Record<string, unknown>,
  onWrite?: () => void,
): Promise<CallToolResult> {
  const write = name === "add_issue_comment";
  if (write && !onWrite) throw new Error("Missing managed write authorization");
  const signal = AbortSignal.any([access.signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const client = new Client({ name: "agent-rishi-github-issues", version: "1.0.0" });
  let dispatched = false;
  const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
    requestInit: {
      headers: {
        authorization: `Bearer ${access.token}`,
        "X-MCP-Tools": name,
        "X-MCP-Readonly": write ? "false" : "true",
      },
    },
    fetch: (target, init) => {
      signal.throwIfAborted();
      const url = target instanceof Request ? target.url : String(target);
      if (url !== ENDPOINT || !access.active()) throw new Error("Integration unavailable");
      const method = init?.method ?? (target instanceof Request ? target.method : "GET");
      if (write && method === "POST") {
        if (typeof init?.body !== "string") throw new Error("Unexpected MCP write encoding");
        const call = JSON.parse(init.body);
        if (call.method === "tools/call") {
          if (dispatched || call.params?.name !== name)
            throw new Error("Duplicate or unexpected write");
          dispatched = true;
          onWrite?.();
        } else if (
          !["initialize", "notifications/initialized", "notifications/cancelled"].includes(
            call.method,
          )
        ) {
          throw new Error("Unexpected MCP write request");
        }
      }
      return fetch(target, { ...init, redirect: "error", signal });
    },
  });
  try {
    const opts = { signal, timeout: TIMEOUT_MS };
    await client.connect(transport, opts);
    const response = CallToolResultSchema.parse(
      await client.callTool({ name, arguments: args }, undefined, opts),
    );
    if (response.isError) throw new Error("GitHub refused the integration call");
    return response;
  } finally {
    await client.close();
  }
}
