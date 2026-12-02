import { z } from "zod";

/** The kind of artifact or stream produced by a media engine. */
export const MediaKind = z.enum(["speech", "image", "video"]);
export type MediaKind = z.infer<typeof MediaKind>;

/** The source of a server-managed media engine, for model profiles and capability overrides. */
export const MediaModelSource = z
  .string()
  .regex(/^media:(?:image|speech|video):[a-z][a-z0-9-]{0,63}$/);

export const mediaModelSource = (kind: MediaKind, engineId: string) => `media:${kind}:${engineId}`;

export function mediaSourceKind(source: string): MediaKind | undefined {
  if (!MediaModelSource.safeParse(source).success) return undefined;
  return MediaKind.parse(source.split(":")[1]);
}
