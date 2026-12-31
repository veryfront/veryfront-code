import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parseAgentPauseCheckpoint } from "./manual-pause.ts";

describe("agent/runtime/manual-pause usage", () => {
  it("accepts a checkpoint usage object with every USD field", () => {
    const usage = {
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      costUsd: 0.002,
      providerInputCostUsd: 0.001,
      providerOutputCostUsd: 0.0005,
      providerCostUsd: 0.0015,
      veryfrontInputChargeUsd: 0.0012,
      veryfrontOutputChargeUsd: 0.0007,
      veryfrontChargeUsd: 0.0019,
      veryfrontBilledUsd: 0.002,
      costCredits: 2,
    };
    const checkpoint = parseAgentPauseCheckpoint({
      version: 1,
      nextStep: 1,
      messages: [],
      toolCalls: [],
      usage,
      latestAssistantText: "",
      completed: false,
      recoveredEmptyResponse: false,
      recoveredInterruptedLocalToolBatch: false,
    });
    assertEquals(checkpoint.usage, usage);
  });
});
