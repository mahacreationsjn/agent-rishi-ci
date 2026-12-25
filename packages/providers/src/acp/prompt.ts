import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { UserInput } from "@agent-rishi/contracts";
import type { AcpContentBlock } from "./protocol";

/** Agent Rishi's role prompt in front of a message (ACP sessions take no system prompt). */
export function withInstructions(input: UserInput, text: string | undefined): UserInput {
  if (!text) return input;
  return { ...input, text: `<instructions>\n${text}\n</instructions>\n\n${input.text}` };
}

/**
 * Agent Rishi input as ACP prompt content. Images go inline (base64) when the agent takes them;
 * files and images it can't take go as links to the file.
 */
export function promptBlocks(input: UserInput, images: boolean): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = [{ type: "text", text: input.text }];
  for (const attachment of input.attachments) {
    if (attachment.type === "file") {
      blocks.push(link(attachment.path, attachment.name, attachment.mediaType));
      continue;
    }
    const source = attachment.source;
    if (source.type === "artifact") {
      throw new Error("Artifact attachments must be resolved to a path or base64 before sending");
    }
    if (!images) {
      if (source.type === "path") blocks.push(link(source.path, attachment.name));
      continue;
    }
    const data =
      source.type === "base64" ? source.data : readFileSync(source.path).toString("base64");
    blocks.push({ type: "image", mimeType: attachment.mediaType, data });
  }
  return blocks;
}

function link(file: string, name?: string, mimeType?: string): AcpContentBlock {
  return {
    type: "resource_link",
    uri: pathToFileURL(file).href,
    name: name ?? path.basename(file),
    ...(mimeType ? { mimeType } : {}),
  };
}
