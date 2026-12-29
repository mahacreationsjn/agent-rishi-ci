/**
 * Which environment secrets a session never gets, whatever its grants say (`docs/foundation.md`
 * §3): names that decide how programs run, and the ones an agent's CLI signs in with. A project's
 * `ANTHROPIC_API_KEY` in a Claude Code session would move that session, and its bill, from the
 * user's plan to that key; a connection is how a session gets a key of its own.
 */

/** How programs are found and started, and what Agent Rishi and git set themselves. */
const RUNS =
  /^(?:PATH|PATHEXT|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|COMSPEC|SHELL|ENV|BASH_ENV|ZDOTDIR|IFS|TMP|TEMP|TMPDIR|CI|NODE_OPTIONS|ELECTRON_RUN_AS_NODE|PYTHONSTARTUP|PYTHONHOME|PERL5OPT|RUBYOPT|JAVA_TOOL_OPTIONS|(?:LD|DYLD|GIT_CONFIG|XDG|AGENT_RISHI|RISHI|OPENCODE)_\w+|GIT_(?:DIR|WORK_TREE|EXEC_PATH|SSH|SSH_COMMAND|ASKPASS))$/i;

/** The variables each CLI takes an account or an address from. */
const SIGN_IN: Record<string, RegExp> = {
  claude: /^(?:ANTHROPIC_\w+|CLAUDE_\w+|AWS_BEARER_TOKEN_BEDROCK)$/i,
  codex: /^(?:OPENAI_\w+|CODEX_\w+)$/i,
  cursor: /^CURSOR_\w+$/i,
  gemini:
    /^(?:GEMINI_\w+|GOOGLE_(?:API_KEY|GENAI_\w+|GEMINI_\w+|CLOUD_PROJECT(?:_ID)?|APPLICATION_CREDENTIALS))$/i,
  antigravity: /^(?:ANTIGRAVITY_\w+|GEMINI_\w+|GOOGLE_API_KEY)$/i,
  // OpenCode offers the models of every AI provider whose key it finds.
  opencode:
    /^(?:(?:ANTHROPIC|OPENAI|GEMINI|GOOGLE|GOOGLE_GENERATIVE_AI|XAI|GROQ|MISTRAL|DEEPSEEK|OPENROUTER|TOGETHER|CEREBRAS|COHERE|PERPLEXITY|FIREWORKS|DEEPINFRA|MOONSHOT|ZHIPU|SARVAM)_API_KEY|ANTHROPIC_\w+|OPENAI_\w+)$/i,
};

/** Why a session of `provider` isn't given the secret `name`; null when it may be. */
export function envSecretWithheld(name: string, provider: string | null): string | null {
  if (RUNS.test(name)) return "it decides how programs run";
  if (provider && SIGN_IN[provider]?.test(name)) {
    return "the agent's CLI would sign in with it; use a connection for that";
  }
  return null;
}
