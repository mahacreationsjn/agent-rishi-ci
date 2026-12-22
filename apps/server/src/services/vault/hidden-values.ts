import { sortValues } from "./redaction";

/**
 * The Vault's values as Agent Rishi hides them (`redaction.ts`): those of the readable items by
 * id, and the replaced and deleted ones. A session that was given one may run on with it after the
 * item changed, and it may still work where it came from, so it stays hidden until the server
 * stops.
 */
export class HiddenValues {
  private readonly current = new Map<string, string>();
  private readonly retired = new Set<string>();
  private sorted: string[] = [];

  /** Every value, longest first. */
  get all(): readonly string[] {
    return this.sorted;
  }

  get(id: string): string | undefined {
    return this.current.get(id);
  }

  has(id: string): boolean {
    return this.current.has(id);
  }

  set(id: string, value: string): void {
    const old = this.current.get(id);
    if (old !== undefined && old !== value) this.retired.add(old);
    this.current.set(id, value);
    this.sort();
  }

  delete(id: string): void {
    const old = this.current.get(id);
    if (old !== undefined) this.retired.add(old);
    this.current.delete(id);
    this.sort();
  }

  /** The Vault is read again: its items are no longer readable, but stay hidden. */
  clear(): void {
    for (const value of this.current.values()) this.retired.add(value);
    this.current.clear();
    this.sort();
  }

  private sort(): void {
    this.sorted = sortValues(new Set([...this.current.values(), ...this.retired]));
  }
}
