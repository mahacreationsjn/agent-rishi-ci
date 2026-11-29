import { describe, expect, it } from "vitest";
import { CheckConnectionModelRequest, ConnectionModel, ModelToolCheck } from "../src/connections";

describe("a connection model's tool-call check", () => {
  const check = {
    at: "2026-11-29T05:00:00.000Z",
    result: "failed",
    message: "Answered without calling the tool",
  };

  it("round-trips on a model, and is null until one ran", () => {
    const model = { id: "org/model:7b", name: null, manual: true, toolCheck: check };
    expect(ConnectionModel.parse(JSON.parse(JSON.stringify(model)))).toEqual(model);
    expect(ConnectionModel.parse({ ...model, toolCheck: null }).toolCheck).toBeNull();
    expect(() => ConnectionModel.parse({ id: "m", name: null, manual: false })).toThrow();
  });

  it("takes only the three results, and nothing more", () => {
    expect(ModelToolCheck.parse(check)).toEqual(check);
    expect(() => ModelToolCheck.parse({ ...check, result: "unknown" })).toThrow();
    expect(() => ModelToolCheck.parse({ ...check, extra: 1 })).toThrow();
  });

  it("is asked for by model id in the body, since ids may hold a slash", () => {
    expect(CheckConnectionModelRequest.parse({ model: "org/model" })).toEqual({
      model: "org/model",
    });
    expect(() => CheckConnectionModelRequest.parse({ model: "" })).toThrow();
    expect(() => CheckConnectionModelRequest.parse({ model: "x".repeat(201) })).toThrow();
    expect(() => CheckConnectionModelRequest.parse({ model: "m", other: 1 })).toThrow();
  });
});
