import { homedir } from "node:os";
import path from "node:path";
import type {
  ModelInfo,
  ProviderCapabilities,
  ProviderStatus,
  SessionOptions,
} from "@agent-rishi/contracts";
import { agentCan, modelsOf } from "../acp/config";
import type { AcpAgentSpec } from "../acp/extensions";
import type { AcpInitializeResult, AcpSessionSetup } from "../acp/protocol";
import { AcpSession } from "../acp/session";
import type { ProviderAdapter, ProviderSession, RefreshModelsOptions } from "../adapter";
import { executableFingerprint, ModelFreshness } from "../freshness";
import { ModelCatalog } from "../models";
import { knownShell } from "../policy/known-shell";
import { withSandbox } from "../sandbox/session";
import type { ResolvedCommand } from "../util/exec";
import type { LocateOptions } from "../util/locate";
import { cursorAllowListNotice } from "./allow-list";
import { cursorAuthGuard, detectCursor, findCursor } from "./detect";
import { cursorExtensions } from "./extensions";
import { GROK_PROVIDER_LABEL, grokAgentSpec } from "./grok";
import type { CursorCliKind } from "./locate";
import { cursorModelInfos, fallbackCursorModels } from "./models";
import { type CursorProbe, probeCursor } from "./probe";

export const CURSOR_PROVIDER_ID = "cursor";

/** How Agent Rishi drives `agent acp`: Cursor's login method, its modes and its extensions. */
export const CURSOR_AGENT: AcpAgentSpec = {
  label: "Cursor",
  args: ["acp"],
  authMethod: "cursor_login",
  // `cursor_login` opens the browser when the CLI's stored login can't be used: check first.
  authGuard: (exe) => cursorAuthGuard(exe),
  modes: { agent: "agent", plan: "plan", readOnly: "ask" },
  extensions: cursorExtensions,
  allowListNotice: cursorAllowListNotice,
  mcpConfigFiles: (cwd) => [cwd, homedir()].map((dir) => path.join(dir, ".cursor", "mcp.json")),
};

/**
 * Honest flags (Principle 5). Approvals and the read-only level go through Cursor's permission
 * requests, decided by Agent Rishi's policy for every call (so autonomy changes apply live), and
 * read-only sessions also run in Cursor's read-only `ask` mode. Plan mode is Cursor's `plan`
 * mode with its plan approval; questions are Cursor's question requests; resume is
 * `session/load`. Not wired up: steering (ACP has no way to add input to a running prompt),
 * rollback, fork and reasoning effort (Cursor lists each effort as its own model). Images, MCP
 * servers (Agent Rishi's tools are an HTTP MCP server) and subagents (child threads, from CLIs
 * that run them as child sessions) follow what the CLI reports in `initialize`, once
 * detection or a session has started it.
 */
const BASE_CAPABILITIES: ProviderCapabilities = {
  resume: true,
  steer: false,
  interrupt: true,
  approvals: true,
  userQuestions: true,
  subagents: false,
  rollback: false,
  fork: false,
  images: false,
  planMode: true,
  reasoningEffort: false,
  mcp: true,
  skills: false,
  liveAutonomy: true,
  readOnly: true,
  osSandbox: true,
};

export interface CursorAdapterOptions {
  executable?: ResolvedCommand;
  /** Where to look for the CLI (tests); default PATH, then its installer's folders. */
  locate?: LocateOptions;
  /** Max time for a probe (detection, model discovery). */
  probeTimeoutMs?: number;
  startTimeoutMs?: number;
  interruptTimeoutMs?: number;
}

/** Grok Build (formerly Cursor) through its CLI's ACP server (`grok acp` or `agent acp`), one process per session (§7.2). */
export class CursorAdapter implements ProviderAdapter {
  readonly id = CURSOR_PROVIDER_ID;
  readonly displayName = GROK_PROVIDER_LABEL;
  private readonly catalog = new ModelCatalog(fallbackCursorModels());
  private readonly freshness = new ModelFreshness();
  private listed = false;
  /** From the last detection; unknown until then (the probe reads `status` itself). */
  private signedIn: boolean | undefined;
  private info: AcpInitializeResult | undefined;
  private found: { command: ResolvedCommand; kind: CursorCliKind } | undefined;
  private probing: Promise<CursorProbe> | undefined;

  constructor(private readonly options: CursorAdapterOptions = {}) {}

  /**
   * The CLI to run: the copy detection validated, else one looked up now whose `--version` is
   * Grok Build's or Cursor's (`findCursor`; results are cached per file). Another program called
   * `grok` or `agent` is never run with anything but `--version`. Undefined when neither is installed.
   */
  private async executable(): Promise<
    { command: ResolvedCommand; kind: CursorCliKind } | undefined
  > {
    if (this.options.executable) {
      if (this.found) return this.found;
      const lookup = await findCursor({
        executable: this.options.executable,
        ...(this.options.probeTimeoutMs ? { timeoutMs: this.options.probeTimeoutMs } : {}),
      });
      if (lookup.command) {
        this.found = { command: lookup.command, kind: lookup.kind ?? "cursor" };
      }
      return this.found;
    }
    if (this.found) return this.found;
    const lookup = await findCursor({
      ...(this.options.locate ? { locate: this.options.locate } : {}),
      ...(this.options.probeTimeoutMs ? { timeoutMs: this.options.probeTimeoutMs } : {}),
    });
    if (lookup.command) {
      this.found ??= { command: lookup.command, kind: lookup.kind ?? "cursor" };
    }
    return this.found;
  }

  async detect(): Promise<ProviderStatus> {
    // A reinstall or an uninstall since the last detection: look again.
    this.found = undefined;
    const status = await detectCursor({
      ...(this.options.executable ? { executable: this.options.executable } : {}),
      ...(this.options.locate ? { locate: this.options.locate } : {}),
      ...(this.options.probeTimeoutMs ? { timeoutMs: this.options.probeTimeoutMs } : {}),
      probe: (exe, signedIn, kind) => {
        this.found = { command: exe, kind };
        this.signedIn = signedIn;
        return this.probe(exe, kind);
      },
    });
    return status;
  }

  /** What the CLI reported in `initialize` refines images, MCP and subagents; the rest is fixed. */
  capabilities(): ProviderCapabilities {
    const info = this.info;
    const caps = info?.agentCapabilities;
    const shell = knownShell();
    return {
      ...BASE_CAPABILITIES,
      ...(shell ? { shell } : {}),
      ...(info && caps
        ? {
            resume: caps.loadSession === true,
            images: caps.promptCapabilities?.image === true,
            mcp: caps.mcpCapabilities?.http === true,
            subagents: agentCan(info, "subagents"),
          }
        : {}),
    };
  }

  models(): ModelInfo[] {
    return this.catalog.list();
  }

  /** When the CLI last answered a models request or a session start, for the copy in use. */
  verifiedAt(): number | undefined {
    const exe = this.options.executable ?? this.found?.command;
    return exe ? this.freshness.confirmedAt(executableFingerprint(exe)) : undefined;
  }

  onModelsChanged(listener: () => void): () => void {
    return this.catalog.subscribe(listener);
  }

  /** Ask the CLI for its models without a session or a model call. Never throws. */
  async refreshModels(opts: RefreshModelsOptions = {}): Promise<void> {
    const found = await this.executable();
    if (!found) return;
    if (
      opts.maxAgeMs !== undefined &&
      !this.probing &&
      this.freshness.isFresh(executableFingerprint(found.command), opts.maxAgeMs)
    ) {
      return;
    }
    await this.probe(found.command, found.kind).catch(() => undefined);
  }

  async openSession(opts: SessionOptions): Promise<ProviderSession> {
    const found = await this.executable();
    if (!found) {
      throw new Error(
        "Grok Build (formerly Cursor) CLI is not installed (no `grok`, `cursor-agent`, or `agent` from Cursor)",
      );
    }
    const spec = found.kind === "grok" ? grokAgentSpec(opts) : CURSOR_AGENT;
    const session = new AcpSession(opts, {
      executable: withSandbox(found.command, "cursor", opts),
      spec,
      onSetup: (setup, info) => this.onSetup(setup, info, found.command),
      ...(this.options.startTimeoutMs ? { startTimeoutMs: this.options.startTimeoutMs } : {}),
      ...(this.options.interruptTimeoutMs
        ? { interruptTimeoutMs: this.options.interruptTimeoutMs }
        : {}),
    });
    try {
      await session.start();
    } catch (error) {
      await session.close();
      throw error;
    }
    return session;
  }

  /** A session reported its models: they are the account's current list. */
  private onSetup(setup: AcpSessionSetup, info: AcpInitializeResult, exe: ResolvedCommand): void {
    this.info = info;
    const reported = modelsOf(setup);
    if (reported?.models.length) this.setModels(cursorModelInfos(reported.models), exe);
  }

  /** One probe at a time; its models replace the catalog. */
  private probe(exe: ResolvedCommand, kind: CursorCliKind): Promise<CursorProbe> {
    const label = kind === "grok" ? "Grok Build" : "Cursor";
    this.probing ??= probeCursor(exe, {
      kind,
      ...(this.signedIn !== undefined ? { signedIn: this.signedIn } : {}),
      ...(this.options.probeTimeoutMs ? { timeoutMs: this.options.probeTimeoutMs } : {}),
    })
      .then((result) => {
        if (result.info) this.info = result.info;
        if (result.models.length) this.setModels(cursorModelInfos(result.models), exe);
        else if (!this.listed) {
          this.catalog.set(
            fallbackCursorModels(
              result.acp
                ? `${label} listed no models yet.`
                : `${label}'s ACP server did not start.`,
            ),
          );
        }
        return result;
      })
      .finally(() => {
        this.probing = undefined;
      });
    return this.probing;
  }

  private setModels(models: ModelInfo[], from: ResolvedCommand): void {
    this.listed = true;
    this.freshness.confirm(executableFingerprint(from));
    this.catalog.set(models);
  }
}
