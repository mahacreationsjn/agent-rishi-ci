// Scripted stand-in for Grok Build (`grok 2.0.31 (...) [unified]`) for unit tests.
// Supports --version, status, --list-models, and `acp` (including --deny args before `acp`).
// FAKE_GROK_VERSION: version output (default "grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]")
// FAKE_GROK_STATUS: status output (default "Logged in as dev@example.com")
// FAKE_GROK_AUTH: "signed_in" (default: cached_token + grok.com) | "signed_out" (only grok.com)
// FAKE_GROK_LIST_MODELS: "signed_out" prints "You are not authenticated." with EXIT CODE 0
// FAKE_GROK_LOG: JSONL log of argv, env (the 10 compat vars), and JSON-RPC messages
// FAKE_GROK_SCRIPT: JSON array of steps to run per `session/prompt`
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const log = process.env.FAKE_GROK_LOG;
const record = (entry) => {
  if (log) appendFileSync(log, `${JSON.stringify(entry)}\n`);
};

if (args[0] === "--version") {
  console.log(
    process.env.FAKE_GROK_VERSION ?? "grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]",
  );
  process.exit(0);
}
if (args[0] === "status") {
  console.log(process.env.FAKE_GROK_STATUS ?? "Logged in as dev@example.com");
  process.exit(0);
}
if (args[0] === "--list-models") {
  if (process.env.FAKE_GROK_LIST_MODELS === "signed_out") {
    console.log("You are not authenticated.");
    process.exit(0); // real Grok Build exits 0 when signed out
  }
  console.log(
    "You are logged in with cursor.com.\nDefault model: grok-4.7\nAvailable models:\n  * grok-4.7 (default)",
  );
  process.exit(0);
}

const acpIndex = args.indexOf("acp");
if (acpIndex < 0) {
  console.error(`unknown command: ${args.join(" ")}`);
  process.exit(1);
}

const compatEnv = {};
for (const [k, v] of Object.entries(process.env)) {
  if (/^GROK_(CLAUDE|CURSOR)_.*_ENABLED$/.test(k)) compatEnv[k] = v;
}
record({ method: "spawn", args, compatEnv });

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const script = process.env.FAKE_GROK_SCRIPT
  ? JSON.parse(readFileSync(process.env.FAKE_GROK_SCRIPT, "utf8"))
  : [];
const waiting = new Map();
let nextId = 1;
let promptIndex = 0;
let authenticated = false;
let session = "grok-sess-1";
let cancel = () => {};

const modes = {
  currentModeId: "default",
  availableModes: [{ id: "default" }, { id: "plan" }, { id: "ask" }],
};
const models = {
  currentModelId: "grok-4.7",
  availableModels: [{ modelId: "grok-4.7", name: "grok-4.7" }],
};

function ask(method, params) {
  const id = nextId++;
  return new Promise((resolve) => {
    waiting.set(id, (answer) => {
      record({ method: `answer:${method}`, params: answer });
      resolve(answer);
    });
    send({ id, method, params: { sessionId: session, ...params } });
  });
}

async function runPrompt(msg) {
  const turn = script[promptIndex++] ?? [
    { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Continued." } } },
  ];
  let cancelled = false;
  let permissionRejected = false;
  cancel = () => {
    cancelled = true;
  };
  let end = {
    stopReason: "end_turn",
    _meta: {
      modelId: "grok-4.7",
      totalTokens: 120,
      inputTokens: 100,
      outputTokens: 20,
      cachedReadTokens: 0,
      reasoningTokens: 0,
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        cachedReadTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        modelCalls: 1,
        numTurns: 1,
        modelUsage: {
          "grok-4.7": {
            inputTokens: 100,
            outputTokens: 20,
            totalTokens: 120,
            cachedReadTokens: 0,
            cacheCreationTokens: 0,
            reasoningTokens: 0,
            modelCalls: 1,
            apiDurationMs: 0,
          },
        },
      },
    },
  };
  for (let i = 0; i < turn.length; i++) {
    const step = turn[i];
    if (cancelled) break;
    if (step.update) {
      send({ method: "session/update", params: { sessionId: session, update: step.update } });
    } else if (step.request) {
      const answer = await ask(step.request, step.params ?? {});
      if (cancelled) break;
      if (step.request === "session/request_permission" && isRejected(step.params, answer)) {
        permissionRejected = true;
        const trailingStop = turn.slice(i + 1).find((s) => s.stopReason);
        const stopMeta = trailingStop?._meta ? trailingStop._meta : end._meta;
        end = {
          stopReason: "cancelled",
          ...(trailingStop?.usage !== undefined ? { usage: trailingStop.usage } : {}),
          _meta: { ...stopMeta, cancellationCategory: "PermissionRejected" },
        };
        break;
      }
    } else if (step.stopReason) {
      end = {
        stopReason: step.stopReason,
        ...(step.usage !== undefined ? { usage: step.usage } : {}),
        ...(step._meta ? { _meta: step._meta } : {}),
      };
    }
  }
  send({
    id: msg.id,
    result: cancelled
      ? {
          stopReason: "cancelled",
          ...(end.usage !== undefined ? { usage: end.usage } : {}),
          ...(end._meta ? { _meta: end._meta } : {}),
        }
      : permissionRejected
        ? {
            stopReason: "cancelled",
            ...(end.usage !== undefined ? { usage: end.usage } : {}),
            _meta: { ...end._meta, cancellationCategory: "PermissionRejected" },
          }
        : end,
  });
}

function isRejected(params, answer) {
  const outcome = answer?.outcome;
  if (outcome?.outcome !== "selected" || typeof outcome.optionId !== "string") return false;
  const options = Array.isArray(params?.options) ? params.options : [];
  return options.some((o) => o.optionId === outcome.optionId && o.kind === "reject_once");
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const resolve = waiting.get(msg.id);
    waiting.delete(msg.id);
    return resolve?.(msg.result ?? { error: msg.error });
  }
  record({ method: msg.method, params: msg.params });
  switch (msg.method) {
    case "initialize": {
      const signedOut = process.env.FAKE_GROK_AUTH === "signed_out";
      return send({
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true },
            mcpCapabilities: { http: true },
          },
          authMethods: signedOut
            ? [{ id: "grok.com", name: "Grok" }]
            : [{ id: "cached_token", name: "Cached token" }, { id: "grok.com", name: "Grok" }],
          _meta: signedOut ? {} : { defaultAuthMethodId: "cached_token" },
        },
      });
    }
    case "authenticate":
      authenticated = msg.params?.methodId === "cached_token";
      return send({ id: msg.id, result: {} });
    case "session/new":
      if (!authenticated) {
        return send({ id: msg.id, error: { code: -32000, message: "Authentication required" } });
      }
      return send({
        id: msg.id,
        result: {
          sessionId: session,
          modes,
          models,
        },
      });
    case "session/load":
      if (!authenticated) {
        return send({ id: msg.id, error: { code: -32000, message: "Authentication required" } });
      }
      if (process.env.FAKE_GROK_FAIL_LOAD === "1") {
        return send({ id: msg.id, error: { code: -32000, message: "Session not found" } });
      }
      if (typeof msg.params?.sessionId === "string" && msg.params.sessionId) {
        session = msg.params.sessionId;
      }
      return send({
        id: msg.id,
        result: {
          sessionId: session,
          modes,
          models,
        },
      });
    case "session/set_mode":
      return send({ id: msg.id, result: {} });
    case "session/prompt":
      return void runPrompt(msg);
    case "session/cancel":
      cancel();
      return;
    default:
      if (msg.id !== undefined) send({ id: msg.id, result: {} });
  }
});
