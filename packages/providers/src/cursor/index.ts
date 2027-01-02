/**
 * Grok Build (formerly Cursor) adapter: drives `grok acp` or the old Cursor CLI's `agent acp`
 * through the generic ACP client, plus discovery, login check, model list and extension methods.
 */
export {
  CURSOR_AGENT,
  CURSOR_PROVIDER_ID,
  CursorAdapter,
  type CursorAdapterOptions,
} from "./adapter";
export {
  type CursorLookup,
  commandName,
  cursorAuthGuard,
  cursorInstallCommand,
  cursorLoginMessage,
  cursorLoginRequired,
  detectCursor,
  findCursor,
  grokLoginRequired,
  parseCursorStatus,
} from "./detect";
export { cursorExtensions, cursorTodos, planMarkdown, questionAnswer } from "./extensions";
export {
  GROK_COMPAT_DISABLE_ENV,
  GROK_PROVIDER_LABEL,
  grokAgentSpec,
  grokDenyPatterns,
  grokExtensions,
  grokToolFacts,
  isGrokRefusalStop,
} from "./grok";
export {
  CURSOR_COMMANDS,
  type CursorCliKind,
  cursorBroken,
  cursorKindOfVersion,
  cursorOnly,
  isCursorVersion,
  NOT_CURSOR,
  parseGrokBuildVersion,
  validateCursorOutput,
} from "./locate";
export {
  cursorModelInfos,
  fallbackCursorModels,
  parseModelList,
} from "./models";
export { type CursorProbe, probeCursor } from "./probe";
