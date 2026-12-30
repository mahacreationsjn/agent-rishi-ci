/**
 * What an agent hears when a session nobody watches (`SessionOptions.ownToolsOnly`) reaches for
 * another server's tool. An agent CLI brings what its user has: the connectors of their account,
 * their plugins' servers, the ones in their config. None of it was given to the factory.
 */
export const OWN_TOOLS_ONLY =
  "Not available: this session runs without anybody watching, so it has only its own tools and Agent Rishi's, not the user's connectors, plugins or other MCP servers. Don't try the same thing again: do the work without it, or say in your report what you couldn't do and why.";
