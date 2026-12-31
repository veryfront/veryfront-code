import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  EXECUTOR_AGENT_MAX_PAYLOAD_BYTES,
  ExecutorAgentError,
  executorAgentFailureCode,
  executorAgentJson,
} from "./executor-agent-schema.ts";

describe("executor failure classification", () => {
  it("keeps explicit credit and spend failures separate from upstream billing errors", () => {
    for (
      const [code, status] of [
        ["INSUFFICIENT_CREDITS", 402],
        ["AI_PROVIDER_SPEND_LIMIT_EXCEEDED", 402],
        ["ai_provider_spend_check_unavailable", 503],
        ["AI_PROVIDER_BILLING_ERROR", 502],
      ] as const
    ) {
      const classified = executorAgentFailureCode(
        { code, message: "provider detail" },
        "EXECUTOR_AGENT_STREAM_FAILED",
      );
      assertEquals(classified, code);
      const error = new ExecutorAgentError(classified);
      assertEquals(error.status, status);
      assertEquals(error.message, code);
    }
  });
  it("charges multibyte text against the encoded payload limit", () => {
    const value = "é".repeat(EXECUTOR_AGENT_MAX_PAYLOAD_BYTES / 2);
    assertThrows(
      () => executorAgentJson(value, "EXECUTOR_AGENT_INPUT_TOO_LARGE"),
      ExecutorAgentError,
      "EXECUTOR_AGENT_INPUT_TOO_LARGE",
    );
    assertEquals(
      executorAgentJson({ value: "ok", absent: undefined }, "EXECUTOR_AGENT_INPUT_TOO_LARGE"),
      { value: "ok" },
    );
  });
});
