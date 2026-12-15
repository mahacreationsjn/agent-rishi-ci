import { tmpdir } from "node:os";
import type { SessionOptions } from "@agent-rishi/contracts";
import { FakeProvider, ProviderRegistry } from "@agent-rishi/providers";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommand, type RunnerCore } from "../src/commands";
import { OperationReceipts } from "../src/receipts";
import { SessionHost } from "../src/session-host";

const options: SessionOptions = {
  sessionId: "s1",
  role: "agent",
  cwd: tmpdir(),
  autonomy: "auto",
  mcpServers: [],
  additionalDirectories: [],
  planMode: false,
};

let host: SessionHost | undefined;
afterEach(async () => {
  await host?.closeAll();
  host = undefined;
});

function makeCore(provider = new FakeProvider()): RunnerCore {
  const registry = new ProviderRegistry([provider]);
  const receipts = new OperationReceipts();
  host = new SessionHost(registry, () => {}, { receipts });
  return {
    instanceId: "inst-1",
    backend: "local",
    receipts,
    registry,
    host,
    isDraining: () => false,
  } as unknown as RunnerCore;
}

describe("runner operation receipts and operation.status", () => {
  it("records receipts on start, send, compact and fork, and clears them on turn_running", async () => {
    const core = makeCore();
    expect(
      await executeCommand(core, { name: "operation.status", operationId: "op-missing" }),
    ).toEqual({
      found: false,
      instanceId: "inst-1",
    });

    await executeCommand(core, {
      name: "session.start",
      operationId: "op-start",
      sessionId: "s1",
      providerId: "fake",
      options,
      checkpoints: false,
    });
    expect(
      await executeCommand(core, { name: "operation.status", operationId: "op-start" }),
    ).toMatchObject({ found: true, instanceId: "inst-1", state: "succeeded" });

    // A message refused by turn_running clears its receipt so it is not marked as sent.
    await executeCommand(core, {
      name: "session.send",
      operationId: "op-send-1",
      sessionId: "s1",
      input: { text: "hold on [approval]", attachments: [] },
    });
    expect(
      await executeCommand(core, { name: "operation.status", operationId: "op-send-1" }),
    ).toEqual({
      found: true,
      instanceId: "inst-1",
      state: "succeeded",
    });

    await expect(
      executeCommand(core, {
        name: "session.send",
        operationId: "op-send-2",
        sessionId: "s1",
        input: { text: "second", attachments: [] },
      }),
    ).rejects.toMatchObject({ code: "turn_running" });
    expect(
      await executeCommand(core, { name: "operation.status", operationId: "op-send-2" }),
    ).toEqual({
      found: false,
      instanceId: "inst-1",
    });

    // A fork keeps its resumeToken in the receipt.
    await executeCommand(core, {
      name: "provider.fork",
      operationId: "op-fork",
      providerId: "fake",
      resumeToken: "fake-s1",
      cwd: ".",
      upTo: "turn-1",
    });
    expect(
      await executeCommand(core, { name: "operation.status", operationId: "op-fork" }),
    ).toEqual({
      found: true,
      instanceId: "inst-1",
      state: "succeeded",
      resumeToken: "fake-s1:fork-1@turn-1",
    });
  });

  it("does not record a receipt when validation fails before the provider call", async () => {
    const core = makeCore();
    await expect(
      executeCommand(core, {
        name: "session.send",
        operationId: "op-unhosted",
        sessionId: "missing",
        input: { text: "hi", attachments: [] },
      }),
    ).rejects.toMatchObject({ code: "unknown_session" });
    expect(
      await executeCommand(core, { name: "operation.status", operationId: "op-unhosted" }),
    ).toEqual({
      found: false,
      instanceId: "inst-1",
    });
  });
});
