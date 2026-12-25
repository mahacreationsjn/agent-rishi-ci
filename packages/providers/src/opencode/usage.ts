import type { Usage } from "@agent-rishi/contracts";
import type { OcTokens } from "./protocol";

/**
 * Token and cost accounting for one turn. OpenCode reports each model call (`step.ended`,
 * `step.failed`, compactions) with its own tokens and USD cost, so a turn's usage is their sum,
 * subagent steps included. OpenCode's `output` excludes reasoning; Agent Rishi's `outputTokens`
 * includes it. `input` already excludes cache reads and writes, as Agent Rishi's does.
 */
export class TurnUsage {
  private input = 0;
  private output = 0;
  private reasoning = 0;
  private cacheRead = 0;
  private cacheWrite = 0;
  private cost = 0;
  /** A call used tokens and OpenCode gave no price for it. */
  private unpriced = false;
  private context: number | undefined;

  constructor(private readonly contextWindow?: number) {}

  /** Fold one model call in. `root` calls (not subagents) set the context occupancy. */
  add(tokens: OcTokens | undefined, costUsd: number | undefined, root = true): void {
    if (tokens) {
      const rawInput = tokenCount(tokens.input);
      const output = tokenCount(tokens.output);
      const reasoning = tokenCount(tokens.reasoning);
      const read = tokenCount(tokens.cache?.read);
      const write = tokenCount(tokens.cache?.write);
      // Some OpenAI-compatible OpenCode backends pass cumulative `tokens.input` including
      // `tokens.cache.read`: if one step's raw sum exceeds `contextWindow` and `input >= read`,
      // subtract `read` so cached tokens are never double-counted.
      // Only for the session's own calls: a subagent's model has another window.
      const input =
        root &&
        read > 0 &&
        this.contextWindow &&
        rawInput >= read &&
        rawInput + read + write + output + reasoning > this.contextWindow
          ? Math.max(0, rawInput - read)
          : rawInput;
      this.input += input;
      this.output += output;
      this.reasoning += reasoning;
      this.cacheRead += read;
      this.cacheWrite += write;
      if (root) this.context = input + read + write + output + reasoning;
      if (input + output + reasoning + read + write > 0 && nonNegative(costUsd) === 0) {
        this.unpriced = true;
      }
    }
    this.cost += nonNegative(costUsd);
  }

  /**
   * The turn's usage so far. Cost is left out when OpenCode reported none (free models, or
   * providers without prices), so the usage ledger can price the model itself, and also when only
   * some calls had one (a subagent on another model): the ledger takes a cost as the whole turn's.
   * The context size is
   * the running turn's alone (`current`): the session shows the latest one reported.
   */
  snapshot(current = true): Usage {
    return {
      inputTokens: this.input,
      outputTokens: this.output + this.reasoning,
      cachedInputTokens: this.cacheRead,
      cacheWriteTokens: this.cacheWrite,
      reasoningTokens: this.reasoning,
      ...(current && this.context !== undefined ? { contextTokens: this.context } : {}),
      ...(this.contextWindow ? { contextWindow: this.contextWindow } : {}),
      ...(this.cost > 0 && !this.unpriced ? { costUsd: round(this.cost) } : {}),
    };
  }
}

/** A turn and its usage so far. */
export interface UsageAccount {
  turnId: string;
  usage: TurnUsage;
}

const nonNegative = (value: number | undefined): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

const tokenCount = (value: number | undefined): number => Math.round(nonNegative(value));

const round = (usd: number): number => Math.round(usd * 1e8) / 1e8;
