import type { Settings } from "@agent-rishi/contracts";
import {
  chooseMediaEngine,
  type MediaEnginePick,
  type MediaEngineRefusal,
  MediaEngineRegistry,
} from "../media/engines";
import { CodexImageEngine, type CodexImageEngineOptions } from "./codex";
import { GeminiImageEngine, type GeminiImageEngineOptions } from "./gemini";
import { OpenAIImageEngine, type OpenAIImageEngineOptions } from "./openai";
import type { ImageEngine, ImageEngineAvailability, ImageEngineId } from "./types";

export type ImageEngineChoice = Settings["imageGeneration"]["engine"];

export type ImageEnginePick = MediaEnginePick<ImageEngine>;

/** The image surface keeps its settings contract and uses the shared media selector. */
export function chooseImageEngine(
  choice: ImageEngineChoice,
  engines: readonly ImageEngine[],
  availability: ReadonlyMap<ImageEngineId, ImageEngineAvailability>,
  refusal?: MediaEngineRefusal<ImageEngine>,
): ImageEnginePick {
  return chooseMediaEngine("image", choice, engines, availability, refusal);
}

export class ImageEngineRegistry extends MediaEngineRegistry<ImageEngine> {
  constructor(engines: readonly ImageEngine[]) {
    super("image", engines);
  }

  pickDefault(
    settings: Pick<Settings["imageGeneration"], "engine">,
    refusal?: MediaEngineRefusal<ImageEngine>,
  ): Promise<ImageEnginePick> {
    return this.pick(settings.engine, refusal);
  }
}

export interface DefaultImageEnginesOptions {
  codex?: CodexImageEngineOptions;
  gemini?: GeminiImageEngineOptions;
  openai?: OpenAIImageEngineOptions;
}

/** Codex, Gemini and OpenAI Images, in that order. API keys are read through the options. */
export function createImageEngineRegistry(
  opts: DefaultImageEnginesOptions = {},
): ImageEngineRegistry {
  return new ImageEngineRegistry([
    new CodexImageEngine(opts.codex),
    new GeminiImageEngine(opts.gemini),
    new OpenAIImageEngine(opts.openai),
  ]);
}
