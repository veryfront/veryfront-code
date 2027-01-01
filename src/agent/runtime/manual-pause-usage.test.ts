import { legacyCharges } from "#veryfront/testing/legacy-usage.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parseAgentPauseCheckpoint } from "./manual-pause.ts";

describe("agent/runtime/manual-pause usage", () => {
  it("reads old checkpoint charges without forwarding them", () => {
    const usage = {
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      costUsd: 0.002,
      providerInputCostUsd: 0.001,
      providerOutputCostUsd: 0.0005,
      providerCostUsd: 0.0015,
      costCredits: 2,
    };
    const checkpoint = parseAgentPauseCheckpoint({
      version: 1,
      nextStep: 1,
      messages: [],
      toolCalls: [],
      usage: { ...usage, ...legacyCharges },
      latestAssistantText: "",
      completed: false,
      recoveredEmptyResponse: false,
      recoveredInterruptedLocalToolBatch: false,
    });
    assertEquals(checkpoint.usage, usage);
  });
});
