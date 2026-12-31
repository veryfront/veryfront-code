import { assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { DurableRunEventPersistenceError } from "../conversation/private-run-event.ts";
import type { ExecutorModelDispatch } from "./executor-model-bridge.ts";
import { assertPersistedModelOptions } from "./executor-model-dispatch-options.ts";

const call: ExecutorModelDispatch = {
  identity: {
    binding: { allocationId: "allocation", invocationId: "invocation", generation: 1 },
    sequence: 1,
    modelCallId: "call",
  },
  mode: "generate",
  model: { id: "google/model", provider: "google" },
  options: { prompt: [], stopSequences: ["first", "second"], maxOutputTokens: 12 },
};

describe("persisted model controls", () => {
  it("compares ordered stop sequences while allowing user schema properties", () => {
    const config = {
      stopSequences: ["first", "second"],
      maxOutputTokens: 12,
      responseSchema: { properties: { temperature: { type: "number" } } },
    };
    const check = (generationConfig: Record<string, unknown>) =>
      assertPersistedModelOptions({
        ...call,
        options: { ...call.options, providerOptions: { google: { generationConfig } } },
      });
    check(config);
    for (
      const change of [{ stopSequences: ["second", "first"] }, { stopSequences: ["first"] }, {
        maxOutputTokens: 13,
      }, { unexpected: true }]
    ) {
      assertThrows(() => check({ ...config, ...change }), DurableRunEventPersistenceError);
    }
    assertThrows(() => check({ maxOutputTokens: 12 }), DurableRunEventPersistenceError);
  });

  it("refuses alternate spellings of persisted controls and foreign reasoning options", () => {
    for (
      const key of [
        "max_output_tokens",
        "Tool-Choice",
        "PREVIOUS_response-ID",
        "thinking",
        "output_config",
      ]
    ) {
      assertThrows(() =>
        assertPersistedModelOptions({
          ...call,
          options: { ...call.options, providerOptions: { gateway: { [key]: 1 } } },
        }), DurableRunEventPersistenceError);
    }
  });
});
