import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createInitialReducerState } from "./reducer.ts";
import {
  classifyRuntimeProviderError,
  decodeRuntimeStreamPart,
} from "./runtime-provider-adapter.ts";

const snapshot = createInitialReducerState().snapshot;
const options = {
  availableToolNames: new Set(["create_file", "web_search"]),
  providerExecutedToolNames: new Set(["web_search"]),
};

describe("runtime stream Provider Adapter", () => {
  it("reports unsupported OpenAI output schemas as actionable terminal failures", () => {
    const error = {
      type: "invalid_request_error",
      code: "invalid_json_schema",
      param: "text.format.schema",
      message: "Invalid schema for response_format: root must be an object. <REDACTED>",
    };
    assertEquals(classifyRuntimeProviderError(error), {
      code: "OUTPUT_SCHEMA_INVALID",
      publicMessage:
        "The model provider rejected the outputSchema. Use a root object with supported JSON Schema keywords. " +
        "For strict output, set additionalProperties: false on every object and include every property in required.",
      retryable: false,
      terminal: true,
    });
  });

  it("looks up existing private tools without consulting an own find override", () => {
    let reads = 0;
    const tools = [{
      id: "call",
      name: "create_file",
      phase: "input_streaming" as const,
      inputText: "synthetic private input",
      inputDeltas: [],
    }];
    Object.defineProperty(tools, "find", {
      get() {
        reads++;
        return Array.prototype.find;
      },
    });
    const signals = decodeRuntimeStreamPart(
      { type: "tool-input-delta", id: "call", delta: "next" },
      { ...snapshot, tools },
      options,
    );
    assertEquals(signals.length, 1);
    assertEquals(reads, 0);
  });
  it("maps runtime parts to provider-neutral signals", () => {
    assertEquals(
      decodeRuntimeStreamPart(
        { type: "text-delta", text: "hi" },
        snapshot,
        options,
      ),
      [{ kind: "protocol", event: { type: "text_content", delta: "hi" } }],
    );
    assertEquals(
      decodeRuntimeStreamPart(
        {
          type: "data-tool-call-status",
          data: { toolCallId: "t1", status: "pending_input" },
        },
        snapshot,
        options,
      ),
      [],
    );
  });

  it("normalizes a finish part's total usage, including the one-hour cache-write share", () => {
    assertEquals(
      decodeRuntimeStreamPart(
        {
          type: "finish",
          finishReason: "stop",
          totalUsage: {
            inputTokens: 12,
            outputTokens: 8,
            cacheCreationInputTokens: 5,
            cacheCreation1hInputTokens: 3,
            cacheReadInputTokens: 2,
            costCredits: 0.5,
            veryfrontInputChargeUsd: 0.04,
            veryfrontOutputChargeUsd: 0.05,
            veryfrontChargeUsd: 0.09,
            veryfrontBilledUsd: 0.09,
            costUsd: 0.03,
            providerInputCostUsd: 0.01,
            providerOutputCostUsd: 0.02,
            providerCostUsd: 0.03,
          },
        },
        snapshot,
        options,
      ),
      [
        {
          kind: "usage",
          usage: {
            inputTokens: 12,
            outputTokens: 8,
            totalTokens: 20,
            cachedInputTokens: 2,
            cacheCreationInputTokens: 5,
            cacheCreation1hInputTokens: 3,
            cacheReadInputTokens: 2,
            costCredits: 0.5,
            costUsd: 0.03,
            providerInputCostUsd: 0.01,
            providerOutputCostUsd: 0.02,
            providerCostUsd: 0.03,
          },
        },
        {
          kind: "protocol",
          event: { type: "step_finish", finishReason: "stop" },
        },
      ],
    );
  });

  it("normalizes result and output payload names", () => {
    const toolSnapshot = {
      ...snapshot,
      tools: [{
        id: "native-1",
        name: "web_search",
        phase: "input_ready" as const,
        inputText: "{}",
        inputDeltas: [],
        input: {},
        providerExecuted: true,
      }],
    };
    assertEquals(
      decodeRuntimeStreamPart(
        {
          type: "tool-result",
          toolCallId: "native-1",
          toolName: "web_search",
          result: { answer: 42 },
        },
        toolSnapshot,
        options,
      ),
      [
        {
          kind: "protocol",
          event: {
            type: "provider_tool_start",
            toolCallId: "native-1",
            toolName: "web_search",
            providerExecuted: true,
          },
        },
        {
          kind: "protocol",
          event: {
            type: "provider_tool_result",
            toolCallId: "native-1",
            toolName: "web_search",
            output: { answer: 42 },
            isError: false,
            providerExecuted: true,
          },
        },
      ],
    );
  });

  it("keeps a preliminary provider error payload as progress and fails a final one", () => {
    const toolSnapshot = {
      ...snapshot,
      tools: [{
        id: "native-1",
        name: "web_search",
        phase: "input_ready" as const,
        inputText: "{}",
        inputDeltas: [],
        input: {},
        providerExecuted: true,
      }],
    };
    const providerError = { type: "web_search_tool_result_error", error_code: "unavailable" };
    const decodeResult = (preliminary: boolean) =>
      decodeRuntimeStreamPart(
        {
          type: "tool-result",
          toolCallId: "native-1",
          toolName: "web_search",
          output: providerError,
          preliminary,
        },
        toolSnapshot,
        options,
      ).at(-1);

    assertEquals(decodeResult(true), {
      kind: "protocol",
      event: {
        type: "provider_tool_result",
        toolCallId: "native-1",
        toolName: "web_search",
        output: providerError,
        isError: false,
        providerExecuted: true,
        preliminary: true,
      },
    });
    assertEquals(decodeResult(false), {
      kind: "protocol",
      event: {
        type: "provider_tool_result",
        toolCallId: "native-1",
        toolName: "web_search",
        output: providerError,
        isError: true,
        providerExecuted: true,
      },
    });
  });

  it("flags configured dynamic tools that the project registry does not know", () => {
    const part = { type: "tool-input-start", id: "call-1", toolName: "create_file" };
    const event = {
      type: "tool_input_start" as const,
      toolCallId: "call-1",
      toolName: "create_file",
    };
    assertEquals(decodeRuntimeStreamPart(part, snapshot, options), [{ kind: "protocol", event }]);
    assertEquals(
      decodeRuntimeStreamPart(part, snapshot, {
        ...options,
        dynamicToolNames: new Set(["create_file"]),
      }),
      [{ kind: "protocol", event: { ...event, dynamic: true } }],
    );
  });

  it("rejects unavailable tools before handoff", () => {
    assertEquals(
      decodeRuntimeStreamPart(
        {
          type: "tool-input-start",
          id: "missing-1",
          toolName: "missing_tool",
        },
        snapshot,
        options,
      )[0],
      {
        kind: "protocol",
        event: {
          type: "tool_input_rejected",
          toolCallId: "missing-1",
          toolName: "missing_tool",
          reason: "unavailable",
        },
      },
    );
    assertEquals(
      decodeRuntimeStreamPart(
        { type: "tool-call", toolCallId: "c1", toolName: "missing_tool", input: {} },
        snapshot,
        options,
      )[0],
      {
        kind: "protocol",
        event: {
          type: "tool_input_rejected",
          toolCallId: "c1",
          toolName: "missing_tool",
          reason: "unavailable",
        },
      },
      "a tool-call for an unavailable tool must be rejected, never handed to execution",
    );
    assertEquals(
      decodeRuntimeStreamPart(
        { type: "tool-input-available", toolCallId: "c1", toolName: "missing_tool", input: {} },
        snapshot,
        options,
      )[0],
      {
        kind: "protocol",
        event: {
          type: "tool_input_rejected",
          toolCallId: "c1",
          toolName: "missing_tool",
          reason: "unavailable",
        },
      },
      "an available tool input for an unavailable tool must be rejected, never handed to execution",
    );
  });

  it("turns unknown provider parts into diagnostic candidates", () => {
    assertEquals(
      decodeRuntimeStreamPart(
        { type: "future-part", secret: "<REDACTED>" },
        snapshot,
        options,
      ),
      [{
        kind: "diagnostic_candidate",
        candidate: {
          kind: "unknown_runtime_part",
          value: { partType: "future-part" },
        },
      }],
    );
  });

  it("uses fixed public text for unknown runtime provider errors", () => {
    const error = classifyRuntimeProviderError(
      new Error("raw provider failure sentinel"),
    );

    assertEquals(error, {
      code: "PROVIDER_STREAM_ERROR",
      publicMessage: "Provider stream failed",
      retryable: true,
      terminal: false,
    });
  });

  it("maps recognized terminal provider errors to non-retryable terminal failures", () => {
    const error = classifyRuntimeProviderError(
      Object.assign(new Error("schema"), {
        responseBody: "Invalid Veryfront schema: defineSchema missing",
      }),
    );

    assertEquals(
      error.code,
      "PROJECT_SCHEMA_ERROR",
      "a recognized provider failure keeps its specific code",
    );
    assertEquals(
      error.retryable,
      false,
      "a recognized terminal provider failure must not be retried",
    );
    assertEquals(
      error.terminal,
      true,
      "a recognized terminal provider failure must be marked terminal",
    );
  });
});
