import type { MediaKind } from "@agent-rishi/contracts";

export interface MediaEngineAvailability {
  available: boolean;
  reason?: string;
}

export interface MediaEngineDescriptor<
  Kind extends MediaKind = MediaKind,
  Id extends string = string,
> {
  readonly kind: Kind;
  readonly id: Id;
  readonly label: string;
  /** Empty when an engine cannot identify the model in advance. */
  readonly defaultModel: string;
  readonly capabilities: { requiresApiKey: boolean };
}

/** The request and result stay specific to the kind, including file outputs and audio streams. */
export interface MediaEngine<Kind extends MediaKind, Request, Result, Id extends string = string>
  extends MediaEngineDescriptor<Kind, Id> {
  detect(): Promise<MediaEngineAvailability>;
  generate(request: Request): Promise<Result>;
}

type DetectableEngine = MediaEngineDescriptor & { detect(): Promise<MediaEngineAvailability> };

export type MediaEngineRefusal<Engine extends MediaEngineDescriptor> = (
  engine: Engine,
) => string | null;

export type MediaEnginePick<Engine extends MediaEngineDescriptor> =
  | { engine: Engine; availability: MediaEngineAvailability }
  | { engine: null; reason: string; code: "disabled" | "unregistered" | "unavailable" | "policy" };

/** Explicit picks remain fixed. Automatic picks prefer a keyless engine in registration order. */
export function chooseMediaEngine<Engine extends MediaEngineDescriptor>(
  kind: MediaKind,
  choice: string,
  engines: readonly Engine[],
  availability: ReadonlyMap<Engine["id"], MediaEngineAvailability>,
  refusal?: MediaEngineRefusal<Engine>,
): MediaEnginePick<Engine> {
  const label = kind.charAt(0).toUpperCase() + kind.slice(1);
  if (choice === "none") {
    return {
      engine: null,
      code: "disabled",
      reason: `${label} generation is turned off in Settings.`,
    };
  }
  if (choice !== "auto") {
    const engine = engines.find((e) => e.id === choice);
    if (!engine) {
      return {
        engine: null,
        code: "unregistered",
        reason: `The ${choice} ${kind} engine is not registered.`,
      };
    }
    const why = refusal?.(engine);
    if (why) return { engine: null, code: "policy", reason: why };
    const status = availability.get(engine.id);
    return status?.available
      ? { engine, availability: status }
      : {
          engine: null,
          code: "unavailable",
          reason: status?.reason ?? `The ${engine.label} ${kind} engine is unavailable.`,
        };
  }
  const reasons = new Map(engines.map((e) => [e.id, refusal?.(e) ?? null]));
  const ordered = [
    ...engines.filter((e) => !e.capabilities.requiresApiKey),
    ...engines.filter((e) => e.capabilities.requiresApiKey),
  ];
  for (const engine of ordered) {
    const status = availability.get(engine.id);
    if (!reasons.get(engine.id) && status?.available) return { engine, availability: status };
  }
  const detail = engines
    .map(
      (e) => `${e.label}: ${reasons.get(e.id) ?? availability.get(e.id)?.reason ?? "unavailable"}`,
    )
    .join(" ");
  return {
    engine: null,
    code: engines.length > 0 && engines.every((e) => reasons.get(e.id)) ? "policy" : "unavailable",
    reason: `No ${kind} engine is available. ${detail}`.trim(),
  };
}

/** One engine's locked keychain must not take the others down with it. */
const unreadable = (): MediaEngineAvailability => ({
  available: false,
  reason: "Its credential could not be read.",
});

/** A typed set of engines of one kind, used at each media route's normal entry point. */
export class MediaEngineRegistry<Engine extends DetectableEngine> {
  private readonly engines: Engine[];

  constructor(
    private readonly kind: Engine["kind"],
    engines: readonly Engine[],
  ) {
    const ids = new Set<string>();
    for (const engine of engines) {
      if (engine.kind !== kind) throw new Error(`Wrong media kind for ${engine.id}`);
      if (ids.has(engine.id)) throw new Error(`Duplicate ${kind} engine: ${engine.id}`);
      ids.add(engine.id);
    }
    this.engines = [...engines];
  }

  list(): readonly Engine[] {
    return this.engines;
  }

  get(id: Engine["id"]): Engine | undefined {
    return this.engines.find((e) => e.id === id);
  }

  async detectAll(): Promise<Map<Engine["id"], MediaEngineAvailability>> {
    return this.detect(this.engines);
  }

  async pick(
    choice: string,
    refusal?: MediaEngineRefusal<Engine>,
  ): Promise<MediaEnginePick<Engine>> {
    const candidates =
      choice === "auto" ? this.engines : this.engines.filter((e) => e.id === choice);
    const availability = await this.detect(candidates.filter((e) => !refusal?.(e)));
    // Re-evaluate policy after awaits. An engine denied initially stays unavailable this time.
    return chooseMediaEngine(this.kind, choice, this.engines, availability, refusal);
  }

  private async detect(
    engines: readonly Engine[],
  ): Promise<Map<Engine["id"], MediaEngineAvailability>> {
    return new Map(
      await Promise.all(
        engines.map(async (e) => [e.id, await e.detect().catch(unreadable)] as const),
      ),
    );
  }
}
