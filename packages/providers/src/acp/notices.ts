/** Warnings for the next turn, each once, however often the agent restarts before it. */
export class PendingNotices {
  private waiting: { message: string; code: string }[] = [];

  add(message: string | undefined, code = "provider_notice"): void {
    if (message && !this.waiting.some((n) => n.message === message))
      this.waiting.push({ message, code });
  }

  /** Hand each to `to`, once. */
  show(to: (message: string, code: string) => void): void {
    for (const { message, code } of this.waiting.splice(0)) to(message, code);
  }
}
