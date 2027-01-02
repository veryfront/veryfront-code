import { assertEquals, assertRejects, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  buildGeneratedAssistantMessage,
  buildStreamFinishUsage,
  getResponseFinishReason,
  reconcileSuppressedProviderMetadata,
} from "./generated-response.ts";
import { readAttachedProviderMetadata } from "./provider-metadata.ts";
import { scriptedModel } from "./model-runtime.test-helpers.ts";
import type { RuntimeGenerateToolCall } from "./runtime-tool-types.ts";
import type { AgentResponse } from "../types.ts";

describe("generated response helpers", () => {
  it("keeps text and tool order while skipping sparse tool slots and attaching private metadata", () => {
    const metadata = { replay: "opaque" };
    const toolCalls: RuntimeGenerateToolCall[] = [];
    toolCalls[0] = { toolCallId: "one", toolName: "first", input: { value: 1 } };
    toolCalls[2] = { toolCallId: "two", toolName: "second", input: {} };
    const message = buildGeneratedAssistantMessage({
      text: "answer",
      toolCalls,
      providerMetadata: metadata,
    }, { id: "message", timestamp: 123 });
    assertEquals(message, {
      id: "message",
      timestamp: 123,
      role: "assistant",
      parts: [
        { type: "text", text: "answer" },
        { type: "tool-first", toolCallId: "one", toolName: "first", args: { value: 1 } },
        { type: "tool-second", toolCallId: "two", toolName: "second", args: {} },
      ],
    });
    assertStrictEquals(readAttachedProviderMetadata(message), metadata);
    assertEquals(
      buildGeneratedAssistantMessage({ text: "" }, { id: "empty", timestamp: 0 }).parts,
      [],
    );
  });

  it("maps usage and accepts only nonempty string finish reasons", () => {
    assertEquals(buildStreamFinishUsage(undefined), undefined);
    assertEquals(
      buildStreamFinishUsage({
        promptTokens: 2,
        completionTokens: 3,
        totalTokens: 5,
        reasoningTokens: 0,
      }),
      {
        inputTokens: 2,
        outputTokens: 3,
        totalTokens: 5,
        reasoningTokens: 0,
      },
    );
    for (const value of [undefined, "", 42, "stop"]) {
      const response: AgentResponse = {
        text: "",
        messages: [],
        toolCalls: [],
        status: "completed",
        metadata: { finishReason: value },
      };
      assertEquals(getResponseFinishReason(response), value === "stop" ? "stop" : undefined);
    }
  });

  it("preserves untouched metadata and uses synthesized replay without a reconciler", async () => {
    const runtime = scriptedModel([{ text: "unused" }]);
    const metadata = { replay: "original" };
    assertStrictEquals(
      await reconcileSuppressedProviderMetadata(runtime, metadata, [], true),
      metadata,
    );
    assertEquals(
      await reconcileSuppressedProviderMetadata(
        runtime,
        undefined,
        [{ id: "x", name: "hidden" }],
        true,
      ),
      undefined,
    );
    assertEquals(
      await reconcileSuppressedProviderMetadata(
        runtime,
        metadata,
        [{ id: "x", name: "hidden" }],
        true,
      ),
      undefined,
    );
  });

  it("forwards suppressions and checks cancellation after reconciliation", async () => {
    const metadata = { replay: "original" };
    const suppressed = [{ id: "x", name: "hidden" }];
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const runtime = scriptedModel([{ text: "unused" }], {
      reconcileProviderMetadata(input) {
        assertStrictEquals(input.providerMetadata, metadata);
        assertStrictEquals(input.suppressedToolCalls, suppressed);
        controller.abort(reason);
        return { replay: "reconciled" };
      },
    });
    await assertRejects(
      () =>
        reconcileSuppressedProviderMetadata(runtime, metadata, suppressed, true, controller.signal),
      Error,
      "cancelled",
    );
  });

  it("rejects discarded metadata with surviving calls and accepts it without survivors", async () => {
    const runtime = scriptedModel([{ text: "unused" }], {
      reconcileProviderMetadata: () => undefined,
    });
    const suppressed = [{ id: "x", name: "hidden" }];
    await assertRejects(
      () => reconcileSuppressedProviderMetadata(runtime, {}, suppressed, true),
      TypeError,
      "surviving tool calls",
    );
    assertEquals(
      await reconcileSuppressedProviderMetadata(runtime, {}, suppressed, false),
      undefined,
    );
  });
});
