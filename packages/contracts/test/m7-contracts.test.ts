import { describe, expect, it } from "vitest";
import {
  AgentMemory,
  isForbiddenMemoryContent,
  MEMORY_DEFAULT_MAX_TOKENS,
  MEMORY_DEFAULT_TOP_K,
  MemoryRetrievalRequest,
  ObserveMemoryInput,
} from "../src";

describe("M7 contracts: unified verified sub-agent memory", () => {
  it("validates AgentMemory, ObserveMemoryInput, and MemoryRetrievalRequest defaults", () => {
    const req = MemoryRetrievalRequest.parse({
      projectId: "proj-1",
      agentRole: "reviewer",
      taskText: "Review runner reconnect backoff",
    });
    expect(req.topK).toBe(MEMORY_DEFAULT_TOP_K);
    expect(req.maxTokens).toBe(MEMORY_DEFAULT_MAX_TOKENS);

    const obs = ObserveMemoryInput.parse({
      projectId: "proj-1",
      agentRole: "builder",
      memoryType: "episodic",
      sourceTaskId: "issue:42",
      title: "Use argument array for SSH spawn",
      content: "Pass ssh arguments as array without shell interpolation.",
    });
    expect(obs.trustSource).toBe("trusted");

    const mem = AgentMemory.parse({
      ...obs,
      id: "mem-1",
      verificationStatus: "unverified",
      createdAt: "2026-12-13T20:00:00.000Z",
      lastUsedAt: "2026-12-13T20:00:00.000Z",
    });
    expect(mem.version).toBe(1);
  });

  it("blocks secrets, private keys, and protected governance tokens", () => {
    expect(isForbiddenMemoryContent("Use key sk-ant-api03-secretvalue123456")).toBe(true);
    expect(isForbiddenMemoryContent("Token ghp_abcdefghijklmnopqrstuv1234")).toBe(true);
    expect(isForbiddenMemoryContent("-----BEGIN RSA PRIVATE KEY-----")).toBe(true);
    expect(isForbiddenMemoryContent("owner_approval_token=override")).toBe(true);
    expect(isForbiddenMemoryContent("budget_ledger_override=true")).toBe(true);
    expect(isForbiddenMemoryContent("Run pnpm lint and biome check before PR.")).toBe(false);
  });
});
