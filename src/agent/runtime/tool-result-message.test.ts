import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ToolDefinition } from "#veryfront/tool";
import {
  hasTrustedPlatformPolicyToolResultPart,
  markTrustedPlatformPolicyToolDefinition,
} from "./skill-policy-enforcement.ts";
import { isToolResultPart } from "./tool-result-continuation.ts";
import { createPolicyAwareToolResultMessage } from "./tool-result-message.ts";

describe("policy-aware tool result messages", () => {
  it("preserves result identity and the provider-executed flag without granting trust by name", () => {
    const result = { submitted: true };
    const message = createPolicyAwareToolResultMessage(
      "call",
      "form_input",
      result,
      undefined,
      true,
      true,
    );
    assertEquals(message.role, "tool");
    const part = message.parts[0]!;
    if (!isToolResultPart(part)) throw new Error("Expected tool result");
    assertEquals(part.toolCallId, "call");
    assertEquals(part.toolName, "form_input");
    assertStrictEquals(part.result, result);
    assertEquals(part.providerExecuted, true);
    assertEquals(hasTrustedPlatformPolicyToolResultPart(part), false);
  });

  it("marks control results only when both definition provenance and execution trust are present", () => {
    const definition = markTrustedPlatformPolicyToolDefinition<ToolDefinition>({
      name: "form_input",
      description: "Request input",
      parameters: { type: "object", properties: {} },
    });
    for (const trustedResult of [false, true]) {
      for (const trustedDefinition of [false, true]) {
        const message = createPolicyAwareToolResultMessage(
          "call",
          "form_input",
          { submitted: true },
          trustedDefinition ? definition : { ...definition },
          false,
          trustedResult,
        );
        const part = message.parts[0]!;
        if (!isToolResultPart(part)) throw new Error("Expected tool result");
        assertEquals(
          hasTrustedPlatformPolicyToolResultPart(part),
          trustedResult && trustedDefinition,
        );
        assertEquals(part.providerExecuted, undefined);
      }
    }
  });
});
