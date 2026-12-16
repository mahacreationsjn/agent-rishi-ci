import { defineProject } from "vitest/config";

export default defineProject({
  // Many suites start fake CLIs, which take seconds on a busy machine: the room the root
  // config's `SPAWNS_PROCESSES` gives the runner's and the server's suites.
  test: { testTimeout: 40_000, hookTimeout: 60_000 },
});
