import { describe, expect, it } from "vitest";
import { levelAllows } from "../src/codex/policy";
import { classifyCommand, type RiskContext } from "../src/policy/risk";

/** What tmux and screen run or type in a terminal they already have (§11.2). */

const ctx: RiskContext = {
  cwd: "/work/repo",
  platform: "linux",
  home: "/home/me",
  tempRoots: ["/tmp"],
  shell: "posix",
  agentRishiHome: "/home/me/.agent-rishi",
};
const asks = (command: string) => !levelAllows("auto", classifyCommand(command, ctx));

describe("a command given to a terminal that is already open", () => {
  it("is judged when tmux runs or types it", () => {
    for (const command of [
      "tmux run-shell 'rm -rf /other'",
      "tmux run -b 'rm -rf /other'",
      "tmux run-s 'rm -rf /other'",
      "tmux run-shell -C \"run-shell 'rm -rf /other'\"",
      "tmux send-keys -t 0 'rm -rf /other' Enter",
      "tmux send -t 0 rm Space -rf Space /other C-m",
      "tmux send-keys 'ls' Enter 'rm -rf /other' Enter",
      "tmux send-keys -X copy-pipe 'rm -rf /other'",
      "tmux -L work send-keys 'rm -rf /other' Enter",
      "tmux -c 'rm -rf /other'",
      "tmux respawn-pane -k -t 0 'rm -rf /other'",
      "tmux respawnw -k 'rm -rf /other'",
      "tmux display-popup -E 'rm -rf /other'",
      "tmux pipe-pane -o 'rm -rf /other'",
      "tmux if-shell 'rm -rf /other' ''",
      "tmux if -F 1 \"run-shell 'rm -rf /other'\"",
      "tmux bind-key -n F5 run-shell 'rm -rf /other'",
      "tmux set-hook -g after-new-window \"run-shell 'rm -rf /other'\"",
      "tmux confirm-before -y \"run-shell 'rm -rf /other'\"",
      "tmux set-buffer 'rm -rf /other' \\; paste-buffer",
      "tmux set -g default-command 'rm -rf /other'",
      "tmux display-message '#(rm -rf /other)'",
      "tmux new -d 'sleep 9' \\; run-shell 'rm -rf /other'",
      "tmux new -d 'sleep 9'; tmux send-keys 'rm -rf /other' Enter",
      "tmux new-window -n build 'rm -rf /other'",
    ]) {
      expect(asks(command), command).toBe(true);
    }
  });

  it("is judged when screen runs or types it", () => {
    for (const command of [
      "screen -S s -X stuff 'rm -rf /other\\n'",
      "screen -S s -X stuff 'ls^Mrm -rf /other^M'",
      "screen -S s -p 0 -X stuff $'rm -rf /other\\n'",
      "screen -S s -X exec rm -rf /other",
      "screen -S s -X exec '.!' rm -rf /other",
      "screen -S s -X screen -t x rm -rf /other",
      "screen -S s -X eval 'stuff \"rm -rf /other\"' 'stuff \\015'",
      "screen -S s -X register a 'rm -rf /other'",
      "screen -S s -X at '#' stuff 'rm -rf /other'",
      "screen -S s -X bind k exec rm -rf /other",
    ]) {
      expect(asks(command), command).toBe(true);
    }
  });

  it("leaves ordinary terminal work alone", () => {
    for (const command of [
      "tmux ls",
      "tmux",
      "tmux -V",
      "tmux kill-session -t dev",
      "tmux capture-pane -p -t dev",
      "tmux new -d -s dev 'pnpm dev'",
      "tmux send-keys -t dev 'pnpm test' Enter",
      "tmux send-keys -t dev C-c",
      "tmux send-keys -t dev q",
      "tmux run-shell 'echo hi'",
      "tmux set -g mouse on",
      "tmux display-message -p '#S'",
      "screen -ls",
      "screen -r dev",
      "screen -S dev -X quit",
      "screen -S dev -X stuff 'pnpm test\\n'",
      "screen -S dev -X stuff ^C",
    ]) {
      expect(asks(command), command).toBe(false);
    }
  });
});
