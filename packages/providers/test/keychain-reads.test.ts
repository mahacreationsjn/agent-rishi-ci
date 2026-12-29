import { describe, expect, it } from "vitest";
import { classifyCommand } from "../src/policy/risk";

const judge = (command: string) =>
  classifyCommand(command, { cwd: "/work/app", home: "/home/me", platform: "darwin" } as never);

describe("commands that read the system's keychain", () => {
  it.each([
    "security find-generic-password -s agent-rishi -w",
    "cd src && security find-generic-password -s agent-rishi -a openai -w | cat",
    "/usr/bin/security find-internet-password -s example.com -w",
    "security dump-keychain -d",
    "security export -k login.keychain",
    "echo 'find-generic-password -s agent-rishi -w' | security -i",
    "bash -c 'security find-generic-password -s agent-rishi -w'",
    "secret-tool lookup service agent-rishi",
    "secret-tool search --all service agent-rishi",
    "keyring get agent-rishi openai",
    "python3 -m keyring get agent-rishi openai",
    'python3 -c \'import keyring; print(keyring.get_password("agent-rishi", "openai"))\'',
    `node -e "new (require('@napi-rs/keyring').Entry)('agent-rishi','openai').getPassword()"`,
    "Get-StoredCredential -Target agent-rishi",
    "keyctl print 12345",
    "keyctl pipe $(keyctl search @u user keyring:vault.dataKey@agent-rishi)",
    "keyctl read 12345",
    "python3 -c 'import keyutils; print(keyutils.read_key(12345))'",
  ])("ask at every level: %s", (command) => {
    expect(judge(command)).toMatchObject({ risky: true, action: "secrets", always: true });
  });

  it.each([
    "security find-identity -v -p codesigning",
    "secret-tool --version",
    "keyctl show",
    "keyctl list @u",
    "npm run security",
    "node -e 'console.log(1)'",
    "grep -r keyring src",
  ])("leave ordinary ones alone: %s", (command) => {
    expect(judge(command).risky).toBe(false);
  });
});
