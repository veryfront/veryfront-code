import type { AgentResponse, Message, MessagePart } from "../types.ts";
import type { ModelRuntime } from "#veryfront/provider";
import type { RuntimeGenerateTextResult } from "./runtime-tool-types.ts";
import { pushPrivateArray } from "#veryfront/security/private-array.ts";
import { PrivateTextEncoder } from "#veryfront/security/private-text.ts";
import {
  createPrivateReadableStream,
  getPrivateStreamReader,
} from "#veryfront/security/private-stream.ts";
import {
  observeGeneratedAgentTurn,
  observeRuntimeStream,
} from "../composition/local-child-execution.ts";
import { closeSSEStream, sendSSE } from "./sse-utils.ts";
import { attachProviderMetadata } from "./provider-metadata.ts";
import {
  pickDefinedUsageFields,
  RUNTIME_USAGE_OPTIONAL_TAIL_FIELDS,
} from "#veryfront/provider/runtime-usage.ts";
import { throwIfAborted } from "./error-utils.ts";

const ObjectHasOwn = Object.hasOwn;
const ArrayIsArray = Array.isArray;

const OUTPUT_SCHEMA_REJECTION_ERROR_EVENT = {
  type: "error",
  error: "Agent output failed outputSchema validation",
  code: "AGENT_OUTPUT_SCHEMA_VALIDATION_FAILED",
} as const;

async function observeGeneratedAgentOutputSchemaFailure(): Promise<void> {
  const encoder = new PrivateTextEncoder();
  const stream = observeRuntimeStream(createPrivateReadableStream<Uint8Array>({
    start(controller) {
      sendSSE(controller, encoder, OUTPUT_SCHEMA_REJECTION_ERROR_EVENT);
      closeSSEStream(controller);
    },
  }));
  const reader = getPrivateStreamReader(stream);
  try {
    while (!(await reader.read()).done) {
      // Drain the synthetic stream so observeRuntimeStream mirrors the error event.
    }
  } finally {
    reader.releaseLock();
  }
}

export async function observeGeneratedAgentOutputSchemaRejection(
  messageId: string,
  response: RuntimeGenerateTextResult,
): Promise<void> {
  await observeGeneratedAgentTurn(messageId, response);
  await observeGeneratedAgentOutputSchemaFailure();
}

export function buildGeneratedAssistantMessage(
  response: RuntimeGenerateTextResult,
  metadata: { id: string; timestamp: number },
): Message {
  const parts: MessagePart[] = [];
  if (response.text) pushPrivateArray(parts, { type: "text", text: response.text });
  const responseToolCalls = response.toolCalls ?? [];
  for (let index = 0; index < responseToolCalls.length; index++) {
    if (!ObjectHasOwn(responseToolCalls, index)) continue;
    const toolCall = responseToolCalls[index]!;
    pushPrivateArray(parts, {
      type: `tool-${toolCall.toolName}`,
      toolCallId: toolCall.toolCallId,
      toolName: toolCall.toolName,
      args: toolCall.input as Record<string, unknown>,
    });
  }
  return attachProviderMetadata({
    ...metadata,
    role: "assistant",
    parts,
  }, response.providerMetadata);
}

export function buildStreamFinishUsage(
  usage: AgentResponse["usage"],
): Record<string, unknown> | undefined {
  if (!usage) {
    return undefined;
  }

  return {
    inputTokens: usage.promptTokens,
    outputTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    ...pickDefinedUsageFields(usage, RUNTIME_USAGE_OPTIONAL_TAIL_FIELDS),
  };
}

export function getResponseFinishReason(response: AgentResponse): string | undefined {
  const finishReason = response.metadata?.finishReason;
  return typeof finishReason === "string" && finishReason.length > 0 ? finishReason : undefined;
}

type ProviderMetadataReconciler = (input: {
  providerMetadata: Record<string, unknown>;
  suppressedToolCalls: readonly { id: string; name: string }[];
  abortSignal?: AbortSignal;
}) => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>;

export async function reconcileSuppressedProviderMetadata(
  modelRuntime: ModelRuntime,
  providerMetadata: Record<string, unknown> | undefined,
  suppressedToolCalls: readonly { id: string; name: string }[],
  hasSurvivingToolCalls: boolean,
  abortSignal?: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  throwIfAborted(abortSignal);
  if (providerMetadata === undefined || suppressedToolCalls.length === 0) {
    return providerMetadata;
  }

  const reconcile = modelRuntime._reconcileProviderMetadata;
  if (typeof reconcile !== "function") {
    return undefined;
  }

  const reconciled = await (reconcile as ProviderMetadataReconciler).call(modelRuntime, {
    providerMetadata,
    suppressedToolCalls,
    abortSignal,
  });
  throwIfAborted(abortSignal);
  if (reconciled === undefined) {
    if (!hasSurvivingToolCalls) {
      return undefined;
    }
    throw new TypeError(
      "Model runtime did not preserve provider metadata for surviving tool calls",
    );
  }
  if (
    reconciled === null ||
    typeof reconciled !== "object" ||
    ArrayIsArray(reconciled)
  ) {
    throw new TypeError(
      "Model runtime returned invalid provider metadata after suppressing a tool call",
    );
  }
  return reconciled;
}
