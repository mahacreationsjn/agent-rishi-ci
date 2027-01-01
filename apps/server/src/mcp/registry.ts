import {
  GITHUB_COMMENT_REQUEST_TOOL,
  isPlanningStep,
  type McpTokenClaims,
  type ToolCallErrorCode,
} from "@agent-rishi/contracts";
import { z } from "zod";
import type { AppServices } from "../services/container";
import { errorMessage, ServiceError } from "../services/errors";
import {
  type AnyServerTool,
  type ToolAvailabilityContext,
  ToolError,
  type ToolImage,
  ToolOutput,
  ToolTimeoutError,
} from "./define";
import { sanitizeToolOutput } from "./output-hygiene";
import { executeWithPolicy, ToolMetricsTracker, validateToolOutput } from "./tool-metrics";

const WEB_TOOLS = ["browser_navigate", "browser_snapshot", "browser_wait", "browser_history"];
const BROWSER_TOOLS = [
  ...WEB_TOOLS,
  "browser_click",
  "browser_type",
  "browser_press",
  "browser_mouse",
  "browser_select",
  "browser_dialog",
  "browser_screenshot",
  "browser_tabs",
];

function teamToolAllowed(rights: readonly string[], name: string): boolean {
  return (
    (rights.includes("write-code") && ["team_read_file", "team_write_file"].includes(name)) ||
    (rights.includes("use-browser") && BROWSER_TOOLS.includes(name)) ||
    (rights.includes("use-web") && WEB_TOOLS.includes(name))
  );
}

/** A tool as listed over MCP (`tools/list`). */
export interface ListedTool {
  name: string;
  description: string;
  inputSchema: { type: "object"; [key: string]: unknown };
  outputSchema?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  annotations?: { readOnlyHint: boolean };
}

/** Result of one tool call, ready to become an MCP `CallToolResult`. */
export interface ToolCallResult {
  text: string;
  isError: boolean;
  /** Images to return as MCP `image` content after the text. */
  images?: ToolImage[];
}

/** Who is calling: an agent (claims from its MCP token) or an API handler. */
export interface ToolCaller extends Omit<McpTokenClaims, "jti"> {
  caller: "mcp" | "ui";
  signal: AbortSignal;
}

/**
 * The tool registry (§8.3). Tools are filtered by the caller's role: a tool outside the role
 * is neither listed nor callable. Inputs are validated with the tool's zod schema.
 */
export class ToolRegistry {
  private readonly byName = new Map<string, AnyServerTool>();
  readonly toolMetrics = new ToolMetricsTracker();

  constructor(
    tools: AnyServerTool[],
    private readonly services: AppServices,
    private readonly log?: (message: string) => void,
  ) {
    for (const tool of tools) {
      if (this.byName.has(tool.name)) throw new Error(`Duplicate tool ${tool.name}`);
      this.byName.set(tool.name, tool);
    }
  }

  /** Tools visible to a role (and caller, when known), in registration order. */
  forRole(role: McpTokenClaims["role"], caller?: ToolAvailabilityContext): AnyServerTool[] {
    const session = caller?.sessionId
      ? this.services.sessionRepo.find(caller.sessionId)?.session
      : undefined;
    const tools = [...this.byName.values()].filter(
      (tool) =>
        !tool.integrationActionKind ||
        tool.integrationActionKind === "read" ||
        // This tool only creates a durable owner approval request. The owner route sends it.
        (tool.name === GITHUB_COMMENT_REQUEST_TOOL &&
          tool.integrationActionKind === "outbound-message"),
    );
    if (session?.team) {
      if (
        caller?.templateId !== session.team.roleId ||
        !this.services.teams.permitsSession(session)
      )
        return [];
      const rights = session.team.permissions?.rights ?? [];
      return tools.filter(
        (tool) =>
          teamToolAllowed(rights, tool.name) ||
          (tool.integrationActionKind === "read" &&
            tool.roles.includes(role) &&
            tool.isAvailable?.(this.services, caller) === true),
      );
    }
    if (session && isPlanningStep(session)) return [];
    return tools.filter(
      (t) =>
        !t.name.startsWith("team_") &&
        t.roles.includes(role) &&
        (t.isAvailable?.(this.services, caller) ?? true),
    );
  }

  /** A role's tools as listed, with their static schemas (see `listNow` for MCP clients). */
  list(role: McpTokenClaims["role"], caller?: ToolAvailabilityContext): ListedTool[] {
    return this.forRole(role, caller).map((tool) => describeTool(tool));
  }

  /**
   * MCP `tools/list` entries for a role (and caller, when known): `list`, plus the parameter
   * descriptions that depend on the server's state now (`ServerTool.describeInput`).
   */
  listNow(role: McpTokenClaims["role"], caller?: ToolAvailabilityContext): Promise<ListedTool[]> {
    return Promise.all(
      this.forRole(role, caller).map(async (tool) => {
        const listed = describeTool(tool);
        if (!tool.describeInput) return listed;
        try {
          return withParamDescriptions(listed, await tool.describeInput(this.services, caller));
        } catch (error) {
          // The tool is still listed, with its static schema.
          this.log?.(`tool ${tool.name}: describing its input failed: ${errorMessage(error)}`);
          return listed;
        }
      }),
    );
  }

  async call(name: string, args: unknown, caller: ToolCaller): Promise<ToolCallResult> {
    const startedAt = Date.now();
    // Counted for each name there is: an agent can ask for any number of others.
    const counted = this.byName.has(name) ? name : "(unknown)";
    const record = (ok: boolean, errorCode: ToolCallErrorCode, attempts: number) => {
      this.toolMetrics.record({
        tool: counted,
        durationMs: Math.max(0, Date.now() - startedAt),
        ok,
        errorCode,
        attempts,
        timestamp: new Date().toISOString(),
      });
    };

    const tool = this.forRole(caller.role, caller).find((t) => t.name === name);
    if (!tool) {
      record(false, "unknown_tool", 1);
      return { text: `Unknown tool: ${name}`, isError: true };
    }
    const parsed = tool.input.safeParse(args ?? {});
    if (!parsed.success) {
      record(false, "invalid_input", 1);
      return { text: invalidInputMessage(name, parsed.error, args ?? {}), isError: true };
    }
    if (tool.scope === "session" && !caller.sessionId) {
      record(false, "missing_scope", 1);
      return { text: `${name} needs a session`, isError: true };
    }
    if (tool.scope === "project" && !caller.projectId) {
      record(false, "missing_scope", 1);
      return { text: `${name} needs a project`, isError: true };
    }
    let attempts = 1;
    try {
      const exec = await executeWithPolicy(name, caller.signal, tool.policy, (signal) =>
        tool.handler(parsed.data, {
          role: caller.role,
          caller: caller.caller,
          signal,
          sessionId: caller.sessionId,
          projectId: caller.projectId,
          services: this.services,
        } as never),
      );
      attempts = exec.attempts;
      const checked = validateToolOutput(name, exec.value, tool.outputSchema, tool.strictOutput);
      if (!checked.ok) {
        record(false, checked.errorCode, attempts);
        return { text: checked.message, isError: true };
      }
      record(true, "none", attempts);
      const shown = (text: string) => (tool.trimOutput ? sanitizeToolOutput(text) : text);
      if (checked.value instanceof ToolOutput) {
        return {
          text: shown(checked.value.text),
          isError: false,
          images: checked.value.images,
        };
      }
      const raw = typeof checked.value === "string" ? checked.value : JSON.stringify(checked.value);
      return { text: shown(raw), isError: false };
    } catch (error) {
      if (error instanceof ToolTimeoutError) {
        record(false, "timeout", attempts);
        return { text: error.message, isError: true };
      }
      if (error instanceof ToolError || error instanceof ServiceError) {
        record(false, "tool_error", attempts);
        return { text: error.message, isError: true };
      }
      this.log?.(
        `tool ${name} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
      record(false, "internal_error", attempts);
      return { text: `${name} failed: ${errorMessage(error)}`, isError: true };
    }
  }
}

/** `a.b[0].c` for an issue path; `input` for the arguments as a whole. */
function pathLabel(path: readonly PropertyKey[]): string {
  const label = path.reduce<string>((acc, key) => {
    if (typeof key === "number") return `${acc}[${key}]`;
    return acc ? `${acc}.${String(key)}` : String(key);
  }, "");
  return label || "input";
}

function valueAt(args: unknown, path: readonly PropertyKey[]): unknown {
  let value = args;
  for (const key of path) {
    if (value === null || typeof value !== "object") return undefined;
    value = (value as Record<PropertyKey, unknown>)[key];
  }
  return value;
}

const count = (n: number) => n.toLocaleString("en-US");

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The text argument holding `<parameter name="<missing>">` (with or without a namespace
 * prefix), when a model accidentally let one argument swallow the next.
 */
function argumentSwallowing(args: unknown, missing: string): string | undefined {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
  let pattern: RegExp | undefined;
  for (const [key, value] of Object.entries(args)) {
    if (key === missing || typeof value !== "string") continue;
    if (!value.includes("parameter") || !value.includes(missing)) continue;
    pattern ??= new RegExp(
      `<(?:[A-Za-z_][\\w.-]*:)?parameter\\s+name\\s*=\\s*(["'])${escapeRegExp(missing)}\\1\\s*>`,
    );
    if (pattern.test(value)) return key;
  }
  return undefined;
}

/**
 * What a model needs to fix a rejected call: each problem with the field it is in (an over-long
 * string with its length and the limit, or a missing argument swallowed into another text
 * argument), and that it may call again. Agents told to call a tool once must not read a
 * validation error as the end of it.
 */
export function invalidInputMessage(name: string, error: z.ZodError, args: unknown): string {
  const problems = error.issues.map((issue) => {
    const at = pathLabel(issue.path);
    const value = valueAt(args, issue.path);
    if (issue.code === "too_big" && issue.origin === "string" && typeof value === "string") {
      return `- ${at} is ${count(value.length)} characters; the limit is ${count(Number(issue.maximum))}. Shorten it.`;
    }
    if (issue.path.length === 1 && typeof issue.path[0] === "string" && value === undefined) {
      const holder = argumentSwallowing(args, issue.path[0]);
      if (holder !== undefined) {
        return `- ${at} is missing because its text ended up inside ${holder}; end ${holder} before it and send ${at} as its own argument.`;
      }
    }
    return `- ${at}: ${issue.message}`;
  });
  return [
    `Invalid input for ${name}, nothing was done:`,
    ...problems,
    `Fix the arguments and call \`${name}\` again.`,
  ].join("\n");
}

/** A listed tool with the descriptions of the named top-level parameters replaced. */
function withParamDescriptions(tool: ListedTool, descriptions: Record<string, string>): ListedTool {
  const properties = { ...(tool.inputSchema.properties as Record<string, object> | undefined) };
  for (const [name, description] of Object.entries(descriptions)) {
    if (properties[name]) properties[name] = { ...properties[name], description };
  }
  return { ...tool, inputSchema: { ...tool.inputSchema, properties } };
}

/** JSON Schema and metadata of a tool for MCP clients. */
export function describeTool(tool: AnyServerTool): ListedTool {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(tool.input, { io: "input" }) as Record<
    string,
    unknown
  >;
  const outputJson = tool.outputSchema
    ? (() => {
        const { $schema: _outIgnored, ...out } = z.toJSONSchema(tool.outputSchema, {
          io: "output",
        }) as Record<string, unknown>;
        return out;
      })()
    : undefined;
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: { ...schema, type: "object" },
    ...(outputJson ? { outputSchema: outputJson } : {}),
    ...(tool.integrationActionKind
      ? { annotations: { readOnlyHint: tool.integrationActionKind === "read" } }
      : {}),
    // Claude Code keeps tools marked this way out of tool-search deferral.
    ...(tool.alwaysLoad ? { _meta: { "anthropic/alwaysLoad": true } } : {}),
  };
}
