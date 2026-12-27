/** Prompts after a refusal in one turn: an agent that keeps asking for what is refused stops there. */
const MAX_FOLLOW_UPS = 5;

/**
 * What goes as the running turn's next prompt once its prompt ends: what an extension asked for
 * (`continueWith`), else a word after a refusal. Some agents end their prompt silently when a
 * call is refused, as if the user had stopped them (`AcpAgentSpec.endsOnRefusal`): after a
 * refusal nobody pressed they are told why, and carry on without that call.
 */
export class FollowUps {
  private asked: string | undefined;
  /** Why the running prompt's last call was refused, until the agent says something after it. */
  private reason: string | undefined;
  private sent = 0;

  /** `on`: whether this agent ends its prompt on a refusal. */
  constructor(private readonly on: () => boolean) {}

  /** A new turn, or one that was stopped: nothing is left to send. */
  beginTurn(): void {
    this.asked = undefined;
    this.reason = undefined;
    this.sent = 0;
  }

  ask(text: string): void {
    this.asked = text;
  }

  refused(reason: string): void {
    this.reason = reason;
  }

  /** The agent wrote on after the refusal: it needs no telling. */
  spoke(): void {
    this.reason = undefined;
  }

  /** The prompt ended: the next one to send, if any. */
  next(): string | undefined {
    const { asked, reason } = this;
    this.asked = this.reason = undefined;
    if (asked) return asked;
    if (!reason || !this.on() || this.sent >= MAX_FOLLOW_UPS) return undefined;
    this.sent++;
    return `Agent Rishi refused that call: ${reason.trim().replace(/\.$/, "")}. Nobody stopped you. Don't try the same thing another way: carry on with the task without it, using the tools you do have, and finish with your answer.`;
  }
}
