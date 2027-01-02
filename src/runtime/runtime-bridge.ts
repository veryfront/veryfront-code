import { ProviderOutputTruncatedError } from "#veryfront/provider/runtime-loader/provider-http.ts";
import { createStreamedToolInputLimit } from "./streamed-tool-input-limit.ts";
import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import { privateTextToLowerCase } from "#veryfront/security/private-text.ts";
import { testPrivateRegExp } from "#veryfront/security/private-regexp.ts";
import { readVeryfrontCloudModelFacts } from "#veryfront/provider/veryfront-cloud/model-catalog.ts";
import { runWithVeryfrontCloudModelCallCapture } from "#veryfront/provider/veryfront-cloud/context.ts";
import {
  forEachPrivateArray,
  joinPrivateArray,
  mapPrivateArray,
  pushPrivateArray,
  somePrivateArray,
} from "#veryfront/security/private-array.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { getPrivateAsyncIterator } from "#veryfront/security/private-iterator.ts";
import {
  closePrivateStream,
  createPrivateReadableStream,
  enqueuePrivateStream,
  errorPrivateStream,
  getPrivateStreamReader,
} from "#veryfront/security/private-stream.ts";
import {
  isAbortSignalAborted,
  throwIfAbortSignalAborted,
} from "#veryfront/platform/compat/abort-signal.ts";
/**
 * Runtime Bridge
 *
 * Centralizes the framework's current runtime edge behind one internal
 * module. Higher-level framework code imports framework-owned runtime
 * types and calls into this bridge at the edge.
 */
import type { TextGenerationRuntimeMessage } from "#veryfront/agent/runtime/text-generation-runtime-message-types.ts";
import { readOwnDataProperty } from "#veryfront/agent/runtime/data-property-descriptor.ts";
import {
  createRuntimeProviderStreamFailure,
  readRuntimeProviderStreamFailureCause,
} from "#veryfront/runtime/provider-stream-error-provenance.ts";
import { resolveKnownProviderTerminalError } from "#veryfront/agent/streaming/stream-outcome.ts";
import { buildRuntimeEventRecordedEvent } from "#veryfront/agent/ag-ui/native-run-events.ts";
import { chainPrivatePromise, resolvePrivatePromise } from "#veryfront/security/private-promise.ts";
import { snapshotProviderJsonValue } from "#veryfront/provider/runtime-loader/json-snapshot.ts";
import { recordErrorCount } from "#veryfront/observability/metrics/index.ts";
import { recordOperatorFailureCode } from "#veryfront/observability/operator-failure-code.ts";
import { serverLogger } from "#veryfront/utils";
import { readCacheWrite1hShare } from "#veryfront/provider/runtime-usage.ts";
import { readToolInputRejection } from "#veryfront/agent/runtime/runtime-tool-errors.ts";
import type {
  RuntimeGenerateTextResult,
  RuntimeStreamPart,
  RuntimeStreamResult,
  RuntimeToolCallRepairFunction,
  RuntimeToolSet,
} from "#veryfront/agent/runtime/runtime-tool-types.ts";
import type {
  EmbeddingRuntime,
  ModelRuntime,
  ModelRuntimeGenerateResult,
  ModelRuntimeStreamResult,
  RuntimeResponseFormat,
} from "#veryfront/provider/types.ts";
import {
  getModelRuntimeId,
  supportsModelRuntimeStructuredOutput,
} from "#veryfront/provider/runtime-inspection.ts";
import { NOT_SUPPORTED } from "#veryfront/errors";
import type { RuntimeReasoningOption } from "#veryfront/agent/types.ts";
import { DurableRunEventPersistenceError } from "#veryfront/agent/conversation/private-run-event.ts";
import type { ChatSystemMessage } from "#veryfront/chat/types.ts";
import type {
  AgentRunModelCallContextEvent,
  AgentRunRuntimeEventRecordedEvent,
  ModelCallMessage,
  ModelCallTool,
} from "./model-call-context.ts";
import { getActiveRunEventSinks } from "./run-event-sink-context.ts";
import { getRuntimeObservationWriterBinding } from "./runtime-observation-carrier.ts";
import type { AgentRunModelCallCaptureReceipt } from "./model-call-capture-receipt.ts";
import {
  buildModelCallContextRequest,
  readModelCallToolChoice,
  resolveModelCallProvider,
  snapshotModelCallAssistantProviderMetadata,
  snapshotModelCallContextMessages,
  snapshotModelCallContextTools,
  snapshotModelCallProviderOptions,
} from "./model-call-context-request.ts";

const cloneStructuredValue = globalThis.structuredClone;
const ObjectDefineProperty = Object.defineProperty;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectHasOwn = Object.hasOwn;
const ObjectFreeze = Object.freeze;
const ArrayIsArray = Array.isArray;
const ObjectEntries = Object.entries;
const ReflectApply = Reflect.apply;
const ReflectOwnKeys = Reflect.ownKeys;
const IntrinsicCrypto = crypto;
const CryptoRandomUUID = IntrinsicCrypto.randomUUID;
const StringPrototypeStartsWith = String.prototype.startsWith;
const SymbolIterator = Symbol.iterator;
const EmptyStructuredCloneTransferList: Transferable[] = [];
ObjectDefineProperty(EmptyStructuredCloneTransferList, SymbolIterator, {
  configurable: false,
  enumerable: false,
  value() {
    return {
      next() {
        return { done: true, value: undefined };
      },
    };
  },
  writable: false,
});
const EmptyStructuredCloneOptions: StructuredSerializeOptions = {
  transfer: EmptyStructuredCloneTransferList,
};
const logger = serverLogger.component("runtime-bridge");

function cloneStructured<T>(value: T): T {
  return ReflectApply(cloneStructuredValue, globalThis, [
    value,
    EmptyStructuredCloneOptions,
  ]) as T;
}

type GenerateTextOptions = {
  model: ModelRuntime;
  system?: unknown;
  messages: TextGenerationRuntimeMessage[];
  tools?: RuntimeToolSet;
  experimental_repairToolCall?: RuntimeToolCallRepairFunction;
  maxStepOutputTokens?: number;
  maxOutputTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  stopSequences?: string[];
  toolChoice?: unknown;
  parallelToolCalls?: boolean;
  seed?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  headers?: HeadersInit;
  providerOptions?: Record<string, unknown>;
  reasoning?: RuntimeReasoningOption;
  responseFormat?: RuntimeResponseFormat;
  abortSignal?: AbortSignal;
};

type StreamTextOptions = {
  model: ModelRuntime;
  system?: unknown;
  messages: TextGenerationRuntimeMessage[];
  tools?: RuntimeToolSet;
  experimental_repairToolCall?: RuntimeToolCallRepairFunction;
  maxStepOutputTokens?: number;
  maxOutputTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  stopSequences?: string[];
  toolChoice?: unknown;
  parallelToolCalls?: boolean;
  seed?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  headers?: HeadersInit;
  providerOptions?: Record<string, unknown>;
  reasoning?: RuntimeReasoningOption;
  responseFormat?: RuntimeResponseFormat;
  includeRawChunks?: boolean;
  abortSignal?: AbortSignal;
};

type EmbedOptions = {
  model: EmbeddingRuntime;
  value: string;
  abortSignal?: AbortSignal;
};

type EmbedManyOptions = {
  model: EmbeddingRuntime;
  values: string[];
  abortSignal?: AbortSignal;
};

type DirectGenerateUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheCreationInputTokens?: number;
  cacheCreation1hInputTokens?: number;
  cacheReadInputTokens?: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
  billableInputTokens?: number;
  billableOutputTokens?: number;
  /** Runtime-reported internal provider cost in USD, not a customer charge or `providerCostUsd` alias. */
  costUsd?: number;
  providerInputCostUsd?: number;
  providerOutputCostUsd?: number;
  providerCostUsd?: number;
  costCredits?: number;
  costSource?: "gateway" | "missing" | "partial";
  billingMode?: "direct" | "deferred";
  usageCaptureStatus?: "complete" | "partial" | "missing";
};

type DirectGenerateResult = {
  content?: Array<
    | { type: "text"; text: string }
    | { type: "tool-call"; toolCallId: string; toolName: string; input: string }
    | {
      type: "tool-result";
      toolCallId: string;
      toolName: string;
      result: unknown;
      isError?: boolean;
    }
    | Record<string, unknown>
  >;
  finishReason?: string | { unified?: string | null } | null;
  usage?: unknown;
  providerMetadata?: Record<string, unknown>;
};

type DirectStreamResult = {
  stream: ReadableStream<unknown>;
};
type DirectTextOptions = GenerateTextOptions | StreamTextOptions;
type DirectModelMessage =
  | Exclude<ModelCallMessage, { role: "assistant" }>
  | (Extract<ModelCallMessage, { role: "assistant" }> & {
    providerMetadata?: Record<string, unknown>;
  });
type ModelCallRequestSource = Pick<
  GenerateTextOptions,
  | "maxOutputTokens"
  | "temperature"
  | "parallelToolCalls"
  | "topP"
  | "topK"
  | "stopSequences"
  | "seed"
  | "presencePenalty"
  | "frequencyPenalty"
  | "reasoning"
>;
type DirectModelOptions = Record<string, unknown> & {
  prompt: DirectModelMessage[];
  tools?: ModelCallTool[];
  abortSignal?: AbortSignal;
} & ModelCallRequestSource;

function readSystemProviderOptions(
  system: unknown,
): Record<string, unknown> | undefined {
  if (!system || typeof system !== "object") return undefined;
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = ReflectApply(ObjectGetOwnPropertyDescriptor, undefined, [
      system,
      "providerOptions",
    ]) as PropertyDescriptor | undefined;
  } catch {
    throw new TypeError(
      "System message providerOptions must be an own enumerable data property",
    );
  }

  if (descriptor === undefined) return undefined;
  if (!ObjectHasOwn(descriptor, "value") || descriptor.enumerable !== true) {
    throw new TypeError(
      "System message providerOptions must be an own enumerable data property",
    );
  }

  const providerOptions = descriptor.value;
  return providerOptions && typeof providerOptions === "object" &&
      !ArrayIsArray(providerOptions)
    ? providerOptions as Record<string, unknown>
    : undefined;
}

function readSystemContent(system: unknown): string | undefined {
  if (!system || typeof system !== "object") return undefined;
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = ReflectApply(ObjectGetOwnPropertyDescriptor, undefined, [
      system,
      "content",
    ]) as PropertyDescriptor | undefined;
  } catch {
    throw new TypeError(
      "System message content must be an own enumerable data property",
    );
  }

  if (descriptor === undefined) return undefined;
  if (!ObjectHasOwn(descriptor, "value") || descriptor.enumerable !== true) {
    throw new TypeError(
      "System message content must be an own enumerable data property",
    );
  }
  return typeof descriptor.value === "string" ? descriptor.value : undefined;
}

function normalizeSystemMessages(system: GenerateTextOptions["system"]): ChatSystemMessage[] {
  if (typeof system === "string") {
    return system.length > 0 ? [{ role: "system", content: system }] : [];
  }

  if (!system || typeof system !== "object") {
    return [];
  }

  const content = readSystemContent(system);
  if (content !== undefined) {
    const providerOptions = readSystemProviderOptions(system);
    return [{
      role: "system",
      content,
      ...(providerOptions ? { providerOptions } : {}),
    }];
  }

  if (ArrayIsArray(system)) {
    const messages: ChatSystemMessage[] = [];
    for (let entryIndex = 0; entryIndex < system.length; entryIndex++) {
      if (!ObjectHasOwn(system, entryIndex)) continue;
      const entry = system[entryIndex]!;
      if (!entry || typeof entry !== "object") continue;
      const entryContent = readSystemContent(entry);
      if (entryContent === undefined) continue;
      const providerOptions = readSystemProviderOptions(entry);
      pushPrivateArray(messages, {
        role: "system",
        content: entryContent,
        ...(providerOptions ? { providerOptions } : {}),
      });
    }
    return messages;
  }

  return [];
}

function getProviderRequestMessages(
  messages: TextGenerationRuntimeMessage[],
): TextGenerationRuntimeMessage[] {
  const requestMessages = mapPrivateArray(messages, (message) => message);

  while (
    requestMessages.length > 0 && requestMessages[requestMessages.length - 1]?.role === "assistant"
  ) {
    requestMessages.length--;
  }

  return requestMessages;
}

function toRuntimePrompt(
  system: readonly ChatSystemMessage[],
  messages: TextGenerationRuntimeMessage[],
): DirectModelMessage[] {
  const prompt: DirectModelMessage[] = mapPrivateArray(system, (message) => ({
    role: "system",
    content: message.content,
    ...(message.providerOptions === undefined ? {} : { providerOptions: message.providerOptions }),
  }));

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    if (!ObjectHasOwn(messages, messageIndex)) continue;
    const message = messages[messageIndex]!;
    switch (message.role) {
      case "system":
        pushPrivateArray(prompt, { role: "system", content: message.content });
        break;
      case "user":
        pushPrivateArray(prompt, {
          role: "user",
          content: typeof message.content === "string"
            ? [{ type: "text", text: message.content }]
            : message.content,
        });
        break;
      case "assistant":
        pushPrivateArray(prompt, {
          role: "assistant",
          content: mapPrivateArray(
            message.content,
            (part) =>
              part.type === "text" ? { type: "text" as const, text: part.text } : {
                type: "tool-call" as const,
                toolCallId: part.toolCallId,
                toolName: part.toolName,
                input: part.input,
              },
          ),
          ...(message.providerMetadata === undefined
            ? {}
            : { providerMetadata: message.providerMetadata }),
        });
        break;
      case "tool":
        pushPrivateArray(prompt, {
          role: "tool",
          content: mapPrivateArray(message.content, (part) => ({
            type: "tool-result" as const,
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            output: part.output,
          })),
        });
        break;
    }
  }

  return prompt;
}

type PersistedCacheControl = {
  type: "ephemeral";
  ttl?: "5m" | "1h";
};

function readOwnEnumerableDataDescriptor(
  value: object,
  key: PropertyKey,
): PropertyDescriptor | undefined {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = ReflectApply(ObjectGetOwnPropertyDescriptor, undefined, [
      value,
      key,
    ]) as PropertyDescriptor | undefined;
  } catch {
    return undefined;
  }
  return descriptor?.enumerable === true && ObjectHasOwn(descriptor, "value")
    ? descriptor
    : undefined;
}

function sanitizePersistedCacheControl(value: unknown): PersistedCacheControl | undefined {
  if (!value || typeof value !== "object" || ArrayIsArray(value)) {
    return undefined;
  }
  const type = readOwnEnumerableDataDescriptor(value, "type");
  if (type?.value !== "ephemeral") {
    return undefined;
  }
  const ttl = readOwnEnumerableDataDescriptor(value, "ttl");
  if (ttl && ttl.value !== undefined && ttl.value !== "5m" && ttl.value !== "1h") {
    return undefined;
  }
  return {
    type: "ephemeral",
    ...(ttl?.value === "5m" || ttl?.value === "1h" ? { ttl: ttl.value } : {}),
  };
}

function sanitizePersistedProviderOptions(
  value: unknown,
): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || ArrayIsArray(value)) {
    return undefined;
  }

  let keys: PropertyKey[];
  try {
    keys = ReflectApply(ReflectOwnKeys, undefined, [value]) as PropertyKey[];
  } catch {
    return undefined;
  }
  const sanitized: Record<string, unknown> = {};
  let retained = false;
  for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
    if (!ObjectHasOwn(keys, keyIndex)) continue;
    const key = keys[keyIndex]!;
    if (typeof key !== "string" || key.length === 0) {
      continue;
    }
    const providerBucket = readOwnEnumerableDataDescriptor(value, key)?.value;
    if (!providerBucket || typeof providerBucket !== "object" || ArrayIsArray(providerBucket)) {
      continue;
    }
    const cacheControl = sanitizePersistedCacheControl(
      readOwnEnumerableDataDescriptor(providerBucket, "cacheControl")?.value,
    );
    if (!cacheControl) {
      continue;
    }
    ReflectApply(ObjectDefineProperty, undefined, [sanitized, key, {
      configurable: true,
      enumerable: true,
      value: { cacheControl },
      writable: true,
    }]);
    retained = true;
  }
  return retained ? sanitized : undefined;
}

function sanitizeModelCallContextMessages(
  messages: readonly DirectModelMessage[],
  captureProviderMetadata = false,
): ModelCallMessage[] {
  return mapPrivateArray(messages, (message) => {
    if (message.role === "assistant") {
      return {
        role: "assistant",
        content: message.content,
        ...(captureProviderMetadata && message.providerMetadata !== undefined
          ? {
            providerMetadata: snapshotModelCallAssistantProviderMetadata(message.providerMetadata),
          }
          : {}),
      };
    }
    if (message.role !== "system") {
      return message;
    }
    const providerOptions = sanitizePersistedProviderOptions(message.providerOptions);
    return {
      role: "system",
      content: message.content,
      ...(providerOptions ? { providerOptions } : {}),
    };
  });
}

function normalizeUsage(usage: unknown): DirectGenerateUsage | undefined {
  if (!usage || typeof usage !== "object") {
    return undefined;
  }

  if ("inputTokens" in usage && typeof usage.inputTokens === "object" && usage.inputTokens) {
    const inputTokens = "total" in usage.inputTokens && typeof usage.inputTokens.total === "number"
      ? usage.inputTokens.total
      : undefined;
    const cacheReadInputTokens =
      "cached" in usage.inputTokens && typeof usage.inputTokens.cached === "number"
        ? usage.inputTokens.cached
        : "cacheRead" in usage.inputTokens && typeof usage.inputTokens.cacheRead === "number"
        ? usage.inputTokens.cacheRead
        : undefined;
    const cacheCreationInputTokens =
      "cacheCreation" in usage.inputTokens && typeof usage.inputTokens.cacheCreation === "number"
        ? usage.inputTokens.cacheCreation
        : undefined;
    const outputTokens =
      "outputTokens" in usage && typeof usage.outputTokens === "object" && usage.outputTokens &&
        "total" in usage.outputTokens && typeof usage.outputTokens.total === "number"
        ? usage.outputTokens.total
        : undefined;
    const reasoningTokens =
      "outputTokens" in usage && typeof usage.outputTokens === "object" && usage.outputTokens &&
        "reasoning" in usage.outputTokens && typeof usage.outputTokens.reasoning === "number"
        ? usage.outputTokens.reasoning
        : undefined;
    return {
      inputTokens,
      outputTokens,
      totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0),
      ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
      ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
      ...(cacheReadInputTokens !== undefined ? { cachedInputTokens: cacheReadInputTokens } : {}),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    };
  }

  const flatUsage = usage as {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    cacheCreationInputTokens?: number;
    cacheCreation1hInputTokens?: number;
    cacheReadInputTokens?: number;
    cachedInputTokens?: number;
    reasoningTokens?: number;
    billableInputTokens?: number;
    billableOutputTokens?: number;
    /** Runtime-reported internal provider cost in USD, not a customer charge or `providerCostUsd` alias. */
    costUsd?: number;
    providerInputCostUsd?: number;
    providerOutputCostUsd?: number;
    providerCostUsd?: number;
    costCredits?: number;
    costSource?: unknown;
    billingMode?: unknown;
    usageCaptureStatus?: unknown;
  };
  const costSource = flatUsage.costSource;
  const billingMode = flatUsage.billingMode;
  const usageCaptureStatus = flatUsage.usageCaptureStatus;
  const cacheCreation1hInputTokens = readCacheWrite1hShare(
    flatUsage.cacheCreationInputTokens,
    flatUsage.cacheCreation1hInputTokens,
  );

  return {
    inputTokens: flatUsage.inputTokens,
    outputTokens: flatUsage.outputTokens,
    totalTokens: flatUsage.totalTokens,
    ...(typeof flatUsage.cacheCreationInputTokens === "number"
      ? { cacheCreationInputTokens: flatUsage.cacheCreationInputTokens }
      : {}),
    ...(cacheCreation1hInputTokens !== undefined ? { cacheCreation1hInputTokens } : {}),
    ...(typeof flatUsage.cacheReadInputTokens === "number"
      ? { cacheReadInputTokens: flatUsage.cacheReadInputTokens }
      : {}),
    ...(typeof flatUsage.cachedInputTokens === "number"
      ? { cachedInputTokens: flatUsage.cachedInputTokens }
      : typeof flatUsage.cacheReadInputTokens === "number"
      ? { cachedInputTokens: flatUsage.cacheReadInputTokens }
      : {}),
    ...(typeof flatUsage.reasoningTokens === "number"
      ? { reasoningTokens: flatUsage.reasoningTokens }
      : {}),
    ...(typeof flatUsage.billableInputTokens === "number"
      ? { billableInputTokens: flatUsage.billableInputTokens }
      : {}),
    ...(typeof flatUsage.billableOutputTokens === "number"
      ? { billableOutputTokens: flatUsage.billableOutputTokens }
      : {}),
    ...(typeof flatUsage.costUsd === "number" ? { costUsd: flatUsage.costUsd } : {}),
    ...(typeof flatUsage.providerInputCostUsd === "number"
      ? { providerInputCostUsd: flatUsage.providerInputCostUsd }
      : {}),
    ...(typeof flatUsage.providerOutputCostUsd === "number"
      ? { providerOutputCostUsd: flatUsage.providerOutputCostUsd }
      : {}),
    ...(typeof flatUsage.providerCostUsd === "number"
      ? { providerCostUsd: flatUsage.providerCostUsd }
      : {}),
    ...(typeof flatUsage.costCredits === "number" ? { costCredits: flatUsage.costCredits } : {}),
    ...(costSource === "gateway" || costSource === "missing" || costSource === "partial"
      ? { costSource }
      : {}),
    ...(billingMode === "direct" || billingMode === "deferred" ? { billingMode } : {}),
    ...(usageCaptureStatus === "complete" ||
        usageCaptureStatus === "missing" ||
        usageCaptureStatus === "partial"
      ? { usageCaptureStatus }
      : {}),
  };
}

function normalizeFinishReason(finishReason: unknown): string | null {
  if (typeof finishReason === "string") {
    return finishReason;
  }

  if (finishReason && typeof finishReason === "object" && "unified" in finishReason) {
    return typeof finishReason.unified === "string" ? finishReason.unified : null;
  }

  return null;
}

function shouldGenerateViaStream(model: ModelRuntime): boolean {
  return model._generateViaStream === true;
}

function parseToolCallInput(input: unknown): unknown {
  if (typeof input !== "string") {
    return input;
  }

  try {
    return JSON.parse(input);
  } catch {
    return input;
  }
}

function isRuntimeProviderToolDefinition(
  value: unknown,
): value is {
  type: "provider";
  id: `${string}.${string}`;
  args: Record<string, unknown>;
} {
  return !!value &&
    typeof value === "object" &&
    "type" in value &&
    value.type === "provider" &&
    "id" in value &&
    typeof value.id === "string" &&
    "args" in value &&
    typeof value.args === "object" &&
    value.args !== null &&
    !ArrayIsArray(value.args);
}

function isRuntimeFunctionToolDefinition(
  value: unknown,
): value is {
  description?: string;
  inputSchema: {
    jsonSchema: unknown;
  };
} {
  return !!value &&
    typeof value === "object" &&
    "inputSchema" in value &&
    !!value.inputSchema &&
    typeof value.inputSchema === "object" &&
    "jsonSchema" in value.inputSchema;
}

async function resolveDirectTools(
  tools: RuntimeToolSet | undefined,
): Promise<ModelCallTool[] | undefined> {
  if (!tools) {
    return undefined;
  }

  const resolvedTools: ModelCallTool[] = [];

  const entries = ObjectEntries(tools);
  for (let index = 0; index < entries.length; index++) {
    const name = entries[index]![0];
    const definition = entries[index]![1];
    if (isRuntimeProviderToolDefinition(definition)) {
      pushPrivateArray(resolvedTools, {
        type: "provider",
        name,
        id: definition.id,
        args: definition.args,
      });
      continue;
    }

    if (!isRuntimeFunctionToolDefinition(definition)) {
      continue;
    }

    const inputSchema = await Promise.resolve(definition.inputSchema.jsonSchema);
    pushPrivateArray(resolvedTools, {
      type: "function",
      name,
      ...(typeof definition.description === "string"
        ? { description: definition.description }
        : {}),
      inputSchema,
    });
  }

  return resolvedTools.length > 0 ? resolvedTools : undefined;
}

/**
 * Reject a requested response format the resolved runtime cannot honor.
 *
 * Both generation paths converge on `buildDirectModelOptions`, so this is the
 * one place where a schema would otherwise be handed to a provider that
 * silently ignores it and returns prose.
 */
function assertStructuredOutputSupported(options: DirectTextOptions): void {
  const responseFormat = options.responseFormat;
  if (!responseFormat || responseFormat.type === "text") return;
  if (supportsModelRuntimeStructuredOutput(options.model, responseFormat)) return;
  throw NOT_SUPPORTED.create({
    detail: `Model "${
      getModelRuntimeId(options.model) ?? "unknown"
    }" does not support structured output format "${responseFormat.type}", so it cannot be applied.`,
  });
}

function buildDirectModelOptions(
  options: DirectTextOptions,
  tools: ModelCallTool[] | undefined,
): DirectModelOptions {
  assertStructuredOutputSupported(options);
  return {
    prompt: toRuntimePrompt(
      normalizeSystemMessages(options.system),
      getProviderRequestMessages(options.messages),
    ),
    maxOutputTokens: options.maxOutputTokens,
    ...(options.maxStepOutputTokens === undefined ? {} : { recoverTruncatedToolInputs: true }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    topP: options.topP,
    topK: options.topK,
    stopSequences: options.stopSequences,
    ...(tools ? { tools } : {}),
    ...(options.toolChoice ? { toolChoice: options.toolChoice } : {}),
    ...(options.parallelToolCalls === undefined
      ? {}
      : { parallelToolCalls: options.parallelToolCalls }),
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    ...(options.presencePenalty !== undefined ? { presencePenalty: options.presencePenalty } : {}),
    ...(options.frequencyPenalty !== undefined
      ? { frequencyPenalty: options.frequencyPenalty }
      : {}),
    ...(options.headers ? { headers: options.headers } : {}),
    ...(options.providerOptions ? { providerOptions: options.providerOptions } : {}),
    ...(options.reasoning ? { reasoning: options.reasoning } : {}),
    ...(options.responseFormat ? { responseFormat: options.responseFormat } : {}),
    ...("includeRawChunks" in options && options.includeRawChunks !== undefined
      ? { includeRawChunks: options.includeRawChunks }
      : {}),
    abortSignal: options.abortSignal,
  };
}

/**
 * Settle a Veryfront Cloud model before anything reads its protocol or
 * capabilities: it settles how it is built on its first async step, so the
 * options validated and built for it, and the request recorded for it, match
 * the request then sent.
 */
async function settleVeryfrontCloudModel(
  model: ModelRuntime,
  abortSignal?: AbortSignal,
): Promise<void> {
  if (readVeryfrontCloudModelFacts(model) !== undefined && typeof model.prepare === "function") {
    await model.prepare(abortSignal);
  }
}

/** Compare only own data fields; exact capture must retain every provider control. */
function matchesPersistedProviderOptions(input: unknown, persisted: unknown): boolean {
  if (input === persisted) return true;
  if (!input || !persisted || typeof input !== "object" || typeof persisted !== "object") {
    return false;
  }
  const inputKeys = ReflectApply(ReflectOwnKeys, undefined, [input]) as PropertyKey[];
  const persistedKeys = ReflectApply(ReflectOwnKeys, undefined, [persisted]) as PropertyKey[];
  if (inputKeys.length !== persistedKeys.length) return false;
  for (let index = 0; index < inputKeys.length; index++) {
    const key = inputKeys[index]!;
    const original = readOwnEnumerableDataDescriptor(input, key);
    const retained = readOwnEnumerableDataDescriptor(persisted, key);
    if (
      !original || !retained || !matchesPersistedProviderOptions(original.value, retained.value)
    ) {
      return false;
    }
  }
  return true;
}

function hasUnsupportedExactCapturePromptProviderOptions(
  directOptions: DirectModelOptions,
): boolean {
  return somePrivateArray(directOptions.prompt, (message) => {
    if (message.role !== "system" || message.providerOptions === undefined) return false;
    const persisted = sanitizePersistedProviderOptions(message.providerOptions);
    return !matchesPersistedProviderOptions(message.providerOptions, persisted);
  });
}

function assertExactModelCallCaptureControlsSupported(
  directOptions: DirectModelOptions,
): void {
  const unsupportedControls: string[] = [];
  // The capture records "none" or a tool choice that names one tool, and no
  // other kind.
  if (
    directOptions.toolChoice !== undefined &&
    readModelCallToolChoice(directOptions.toolChoice) === undefined
  ) {
    pushPrivateArray(unsupportedControls, "toolChoice");
  }
  forEachPrivateArray(
    [
      "headers",
      "includeRawChunks",
    ] as const,
    (field) => {
      if (directOptions[field] !== undefined) pushPrivateArray(unsupportedControls, field);
    },
  );
  if (hasUnsupportedExactCapturePromptProviderOptions(directOptions)) {
    pushPrivateArray(unsupportedControls, "system.providerOptions");
  }
  if (unsupportedControls.length === 0) return;
  throw new DurableRunEventPersistenceError(
    `Exact model call capture does not support these provider controls: ${
      joinPrivateArray(unsupportedControls, ", ")
    }`,
  );
}

function randomUUID(): string {
  return ReflectApply(CryptoRandomUUID, IntrinsicCrypto, []) as string;
}

const CaptureReceiptUuidPattern =
  /^(?:00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff|[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;
const CaptureReceiptFields = ["eventId", "projectId", "runId", "modelCallId"] as const;

function isPropertyRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return !!value && typeof value === "object" && !ArrayIsArray(value);
}

function readCaptureReceiptStringField(
  value: Record<PropertyKey, unknown>,
  key: string,
): string | undefined {
  const descriptor = ReflectApply(ObjectGetOwnPropertyDescriptor, undefined, [value, key]) as
    | PropertyDescriptor
    | undefined;
  return descriptor?.enumerable === true && ObjectHasOwn(descriptor, "value") &&
      typeof descriptor.value === "string"
    ? descriptor.value
    : undefined;
}

function readModelCallCaptureReceipt(
  value: unknown,
): AgentRunModelCallCaptureReceipt | undefined {
  if (!isPropertyRecord(value)) return undefined;
  const keys = ReflectApply(ReflectOwnKeys, undefined, [value]) as PropertyKey[];
  if (keys.length !== CaptureReceiptFields.length) return undefined;
  for (let index = 0; index < CaptureReceiptFields.length; index++) {
    const field = CaptureReceiptFields[index];
    if (field === undefined || !ObjectHasOwn(value, field)) return undefined;
  }
  const eventId = readCaptureReceiptStringField(value, "eventId");
  const projectId = readCaptureReceiptStringField(value, "projectId");
  const runId = readCaptureReceiptStringField(value, "runId");
  const modelCallId = readCaptureReceiptStringField(value, "modelCallId");
  if (
    !eventId || !projectId || !runId || !modelCallId ||
    !testPrivateRegExp(CaptureReceiptUuidPattern, projectId) ||
    !testPrivateRegExp(CaptureReceiptUuidPattern, runId) ||
    !testPrivateRegExp(CaptureReceiptUuidPattern, modelCallId)
  ) {
    return undefined;
  }
  return { eventId, projectId, runId, modelCallId };
}

async function emitModelCallContextEvent(
  model: ModelRuntime,
  directOptions: DirectModelOptions,
): Promise<
  | {
    receipt: AgentRunModelCallCaptureReceipt | undefined;
    assertActive: () => void;
  }
  | undefined
> {
  const sinks = getActiveRunEventSinks();
  if (!sinks.mandatory && !sinks.public) return undefined;
  const writerBinding = getRuntimeObservationWriterBinding(sinks.mandatory);
  const writerScope = writerBinding?.scope;
  const captureEnabled = writerBinding !== undefined &&
    readVeryfrontCloudModelFacts(model) !== undefined;
  if (captureEnabled) {
    writerBinding.assertActive();
    assertExactModelCallCaptureControlsSupported(directOptions);
  }
  const request = buildModelCallContextRequest(model, directOptions, captureEnabled);
  const modelCallId = captureEnabled ? randomUUID() : undefined;

  const event: AgentRunModelCallContextEvent = {
    type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
    ...(modelCallId ? { modelCallId } : {}),
    ...(model.modelId
      ? {
        model: {
          id: model.modelId,
          ...(resolveModelCallProvider(model)
            ? { modelProvider: resolveModelCallProvider(model) }
            : {}),
        },
      }
      : {}),
    ...(request ? { request } : {}),
    messages: snapshotModelCallContextMessages(
      sanitizeModelCallContextMessages(directOptions.prompt, captureEnabled),
    ),
    ...(directOptions.tools ? { tools: snapshotModelCallContextTools(directOptions.tools) } : {}),
  };

  const assertActive = () => {
    if (directOptions.abortSignal) {
      throwIfAbortSignalAborted(directOptions.abortSignal);
    }
    writerBinding?.assertActive();
  };

  const cloneEvent = (includeExactMetadata = true):
    | { ok: true; event: AgentRunModelCallContextEvent }
    | { ok: false; error: unknown } => {
    try {
      const { request: _privateRequest, ...publicEvent } = event;
      const publicRequest = includeExactMetadata
        ? undefined
        : buildModelCallContextRequest(model, directOptions);
      const observedEvent = includeExactMetadata ? event : {
        ...publicEvent,
        ...(publicRequest ? { request: publicRequest } : {}),
        messages: snapshotModelCallContextMessages(
          sanitizeModelCallContextMessages(directOptions.prompt),
        ),
      };
      return { ok: true, event: cloneStructured(observedEvent) };
    } catch (error) {
      const failureClass = error instanceof DOMException && error.name === "DataCloneError"
        ? "DataCloneError"
        : "unknown";
      recordErrorCount({
        slug: "model-call-context-clone-failed",
        failure_class: failureClass,
      });
      logger.warn("Model call context event was not persisted because it is not cloneable", {
        failureClass,
      });
      return { ok: false, error };
    }
  };
  const mandatoryClone = sinks.mandatory ? cloneEvent() : undefined;
  if (mandatoryClone?.ok === false) {
    throw new DurableRunEventPersistenceError(
      "Mandatory model call context event is not cloneable",
      { cause: mandatoryClone.error },
    );
  }
  const mandatoryEvent = mandatoryClone?.ok ? mandatoryClone.event : undefined;
  if (
    captureEnabled && mandatoryEvent?.request?.providerOptions !== undefined &&
    !snapshotBoundedJsonValue(
      privateJsonParse(privateJsonStringify(mandatoryEvent, null, undefined, 10 * 1024 * 1024)),
      10 * 1024 * 1024,
      10 * 1024 * 1024,
    ).success
  ) {
    throw new DurableRunEventPersistenceError(
      "Exact model call context exceeds its JSON envelope limits",
    );
  }
  const publicClone = sinks.public && sinks.public !== sinks.mandatory
    ? cloneEvent(false)
    : undefined;
  const publicEvent = publicClone?.ok ? publicClone.event : undefined;
  let acknowledgement: unknown;
  if (sinks.mandatory && mandatoryEvent) {
    acknowledgement = await sinks.mandatory(mandatoryEvent);
  }
  if (sinks.public && sinks.public !== sinks.mandatory && publicEvent) {
    await sinks.public(publicEvent);
  }
  assertActive();
  if (!captureEnabled || !writerScope) {
    if (acknowledgement !== undefined) {
      throw new DurableRunEventPersistenceError(
        "Model call capture receipt was returned without an active writer scope",
      );
    }
    return { receipt: undefined, assertActive };
  }
  const receipt = readModelCallCaptureReceipt(acknowledgement);
  if (
    receipt === undefined ||
    modelCallId === undefined ||
    privateTextToLowerCase(receipt.modelCallId) !== privateTextToLowerCase(modelCallId) ||
    privateTextToLowerCase(receipt.runId) !== privateTextToLowerCase(writerScope.canonicalRunId) ||
    privateTextToLowerCase(receipt.projectId) !== privateTextToLowerCase(writerScope.projectId)
  ) {
    throw new DurableRunEventPersistenceError(
      "Model call capture receipt is missing or invalid",
    );
  }
  return {
    receipt: ReflectApply(ObjectFreeze, Object, [receipt]) as AgentRunModelCallCaptureReceipt,
    assertActive,
  };
}

function runWithModelCallCapture<T>(
  capture:
    | {
      receipt: AgentRunModelCallCaptureReceipt | undefined;
      assertActive: () => void;
    }
    | undefined,
  operation: () => T,
): T {
  return runWithVeryfrontCloudModelCallCapture(
    capture ?? { receipt: undefined, assertActive() {} },
    operation,
  );
}

/** Operator code for a model call failure from the provider with no curated provider diagnostic. */
const MODEL_CALL_PROVIDER_FAILURE_UNCLASSIFIED_CODE = "MODEL_CALL_PROVIDER_FAILURE_UNCLASSIFIED";
/** Operator code for a model call failure with no provider provenance and no curated diagnostic. */
const MODEL_CALL_FAILURE_UNCLASSIFIED_CODE = "MODEL_CALL_FAILURE_UNCLASSIFIED";

/**
 * The durable observation keeps the generic message with no code. Operators get a platform code,
 * chosen from the failure's provenance only, never from its text.
 */
function resolveGenerateFailureObservation(error: unknown): AgentRunRuntimeEventRecordedEvent {
  const providerFailure = readRuntimeProviderStreamFailureCause(error);
  const knownProviderError = resolveKnownProviderTerminalError(
    providerFailure.found ? providerFailure.cause : error,
  );
  if (!knownProviderError) {
    recordOperatorFailureCode(
      providerFailure.found
        ? MODEL_CALL_PROVIDER_FAILURE_UNCLASSIFIED_CODE
        : MODEL_CALL_FAILURE_UNCLASSIFIED_CODE,
      {
        logMessage: "[runtime-bridge] Model call failure recorded without a public code",
        spanEvent: "agent_run.model_call_unclassified_failure",
      },
    );
  }
  const durable = buildRuntimeEventRecordedEvent({
    runtime: "veryfront",
    kind: "agent_error",
    value: knownProviderError
      ? { message: knownProviderError.message, code: knownProviderError.code }
      : { message: "Provider stream failed" },
  }).durable;
  if (
    durable.type !== "RUNTIME_EVENT_RECORDED" || typeof durable.runtime !== "string" ||
    typeof durable.kind !== "string"
  ) {
    throw new TypeError("Invalid runtime event observation");
  }
  return {
    type: durable.type,
    runtime: durable.runtime,
    kind: durable.kind,
    value: durable.value,
  };
}

async function emitGenerateFailureObservation(error: unknown): Promise<void> {
  const sinks = getActiveRunEventSinks();
  if (!sinks.mandatory && !sinks.public) return;
  const event = resolveGenerateFailureObservation(error);
  const mandatoryEvent = sinks.mandatory ? cloneStructured(event) : undefined;
  const publicEvent = sinks.public && sinks.public !== sinks.mandatory
    ? cloneStructured(event)
    : undefined;
  if (sinks.mandatory && mandatoryEvent) await sinks.mandatory(mandatoryEvent);
  if (sinks.public && sinks.public !== sinks.mandatory && publicEvent) {
    await sinks.public(publicEvent);
  }
}

function observeGenerateFailure<T>(
  operation: () => T | PromiseLike<T>,
  abortSignal?: AbortSignal,
): Promise<T> {
  const observed = chainPrivatePromise(resolvePrivatePromise(), operation);
  return chainPrivatePromise(observed, (value) => value, async (error) => {
    if (!abortSignal || !isAbortSignalAborted(abortSignal)) {
      await emitGenerateFailureObservation(error);
    }
    throw error;
  });
}

function createGenerateFailureObserver(
  abortSignal?: AbortSignal,
): (error: unknown) => Promise<never> {
  let observation: Promise<void> | undefined;
  return async (error: unknown): Promise<never> => {
    if (!abortSignal || !isAbortSignalAborted(abortSignal)) {
      observation ??= emitGenerateFailureObservation(error);
      await observation;
    }
    throw error;
  };
}

function isDirectToolCallPart(
  part: unknown,
): part is { type: "tool-call"; toolCallId: string; toolName: string; input: unknown } {
  return !!part &&
    typeof part === "object" &&
    "type" in part &&
    part.type === "tool-call" &&
    "toolCallId" in part &&
    typeof part.toolCallId === "string" &&
    "toolName" in part &&
    typeof part.toolName === "string";
}

function isDirectTextPart(part: unknown): part is { type: "text"; text: string } {
  return !!part &&
    typeof part === "object" &&
    "type" in part &&
    part.type === "text" &&
    "text" in part &&
    typeof part.text === "string";
}

function isDirectToolResultPart(
  part: unknown,
): part is {
  type: "tool-result";
  toolCallId: string;
  toolName: string;
  result: unknown;
  isError?: boolean;
  providerExecuted?: boolean;
} {
  return !!part &&
    typeof part === "object" &&
    "type" in part &&
    part.type === "tool-result" &&
    "toolCallId" in part &&
    typeof part.toolCallId === "string" &&
    "toolName" in part &&
    typeof part.toolName === "string" &&
    "result" in part;
}

function buildDirectGenerateResult(
  result: ModelRuntimeGenerateResult | DirectGenerateResult,
): RuntimeGenerateTextResult {
  let text = "";
  let reasoning = "";
  const toolCalls: RuntimeGenerateTextResult["toolCalls"] = [];
  const toolResults: RuntimeGenerateTextResult["toolResults"] = [];

  const content = result.content ?? [];
  for (let partIndex = 0; partIndex < content.length; partIndex++) {
    if (!ObjectHasOwn(content, partIndex)) continue;
    const part = content[partIndex]!;
    if (
      part && typeof part === "object" && "type" in part && part.type === "reasoning" &&
      "text" in part && typeof part.text === "string"
    ) {
      reasoning += part.text;
      continue;
    }
    if (isDirectTextPart(part)) {
      text += part.text;
      continue;
    }

    if (isDirectToolCallPart(part)) {
      pushPrivateArray(toolCalls, {
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        input: parseToolCallInput(part.input),
      });
    }

    if (isDirectToolResultPart(part)) {
      pushPrivateArray(toolResults, {
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        result: part.result,
        ...(part.isError === true ? { isError: true } : {}),
        ...(part.providerExecuted === true ? { providerExecuted: true } : {}),
      });
    }
  }

  return {
    text,
    ...(reasoning ? { reasoning } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(toolResults.length > 0 ? { toolResults } : {}),
    usage: normalizeUsage(result.usage),
    finishReason: normalizeFinishReason(result.finishReason),
    ...(result.providerMetadata === undefined ? {} : { providerMetadata: result.providerMetadata }),
  };
}

function streamUsageToGenerateUsage(
  totalUsage: Extract<RuntimeStreamPart, { type: "finish" }>["totalUsage"],
): RuntimeGenerateTextResult["usage"] {
  if (!totalUsage) {
    return undefined;
  }

  const inputTokens = totalUsage.inputTokens;
  const outputTokens = totalUsage.outputTokens;
  const totalTokens = totalUsage.totalTokens ??
    (inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : undefined);

  return {
    inputTokens,
    outputTokens,
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(totalUsage.cacheCreationInputTokens !== undefined
      ? { cacheCreationInputTokens: totalUsage.cacheCreationInputTokens }
      : {}),
    ...(totalUsage.cacheCreation1hInputTokens !== undefined
      ? { cacheCreation1hInputTokens: totalUsage.cacheCreation1hInputTokens }
      : {}),
    ...(totalUsage.cacheReadInputTokens !== undefined
      ? { cacheReadInputTokens: totalUsage.cacheReadInputTokens }
      : {}),
    ...(totalUsage.cachedInputTokens !== undefined
      ? { cachedInputTokens: totalUsage.cachedInputTokens }
      : {}),
    ...(totalUsage.reasoningTokens !== undefined
      ? { reasoningTokens: totalUsage.reasoningTokens }
      : {}),
    ...(totalUsage.billableInputTokens !== undefined
      ? { billableInputTokens: totalUsage.billableInputTokens }
      : {}),
    ...(totalUsage.billableOutputTokens !== undefined
      ? { billableOutputTokens: totalUsage.billableOutputTokens }
      : {}),
    ...(totalUsage.costUsd !== undefined ? { costUsd: totalUsage.costUsd } : {}),
    ...(totalUsage.providerInputCostUsd !== undefined
      ? { providerInputCostUsd: totalUsage.providerInputCostUsd }
      : {}),
    ...(totalUsage.providerOutputCostUsd !== undefined
      ? { providerOutputCostUsd: totalUsage.providerOutputCostUsd }
      : {}),
    ...(totalUsage.providerCostUsd !== undefined
      ? { providerCostUsd: totalUsage.providerCostUsd }
      : {}),
    ...(totalUsage.costCredits !== undefined ? { costCredits: totalUsage.costCredits } : {}),
    ...(totalUsage.costSource !== undefined ? { costSource: totalUsage.costSource } : {}),
    ...(totalUsage.billingMode !== undefined ? { billingMode: totalUsage.billingMode } : {}),
    ...(totalUsage.usageCaptureStatus !== undefined
      ? { usageCaptureStatus: totalUsage.usageCaptureStatus }
      : {}),
  };
}

async function buildGenerateResultFromStream(
  stream: ReadableStream<unknown>,
  checkInput?: ToolInputLimit,
): Promise<RuntimeGenerateTextResult> {
  let text = "";
  let reasoning = "";
  let usage: RuntimeGenerateTextResult["usage"];
  let finishReason: string | null = null;
  let providerMetadata: Record<string, unknown> | undefined;
  const toolCalls = createPrivateMap<
    string,
    NonNullable<RuntimeGenerateTextResult["toolCalls"]>[number]
  >();
  const toolInputs = createPrivateMap<
    string,
    { toolCallId: string; toolName: string; input: string }
  >();
  const toolResults: NonNullable<RuntimeGenerateTextResult["toolResults"]> = [];

  for await (const rawPart of getPrivateAsyncIterator(mapReadableStream(stream, checkInput))) {
    if (!rawPart || typeof rawPart !== "object" || !("type" in rawPart)) {
      continue;
    }

    const part = rawPart as RuntimeStreamPart;

    switch (part.type) {
      case "reasoning-delta":
        reasoning += part.delta;
        break;

      case "text-delta":
        text += part.text;
        break;

      case "tool-input-start":
        toolInputs.set(part.id, {
          toolCallId: part.id,
          toolName: part.toolName,
          input: "",
        });
        break;

      case "tool-input-delta": {
        const input = toolInputs.get(part.id);
        if (input) {
          input.input += part.delta;
        }
        break;
      }

      case "tool-input-end": {
        const input = toolInputs.get(part.id);
        if (input) {
          toolCalls.set(input.toolCallId, {
            toolCallId: input.toolCallId,
            toolName: input.toolName,
            input: parseToolCallInput(input.input),
          });
        }
        break;
      }

      case "tool-input-available": {
        const toolCallId = part.toolCallId ?? part.id;
        if (toolCallId) {
          toolCalls.set(toolCallId, {
            toolCallId,
            toolName: part.toolName,
            input: parseToolCallInput(part.input),
          });
        }
        break;
      }

      case "tool-call":
        toolCalls.set(part.toolCallId, {
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          input: parseToolCallInput(part.input),
        });
        break;

      case "tool-result": {
        const inputError = readToolInputRejection(part);
        if (inputError !== undefined) {
          // Pair the sanitized replay call with its terminal result before handing off.
          const { toolCallId, toolName } = part;
          toolCalls.set(toolCallId, { toolCallId, toolName, input: {} });
          pushPrivateArray(toolResults, {
            toolCallId,
            toolName,
            result: inputError,
            isError: true,
            inputRejected: true,
          });
          break;
        }
        const result = part.result ?? part.output ?? part.error;
        pushPrivateArray(toolResults, {
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          result,
          ...(part.isError === true || part.error !== undefined ? { isError: true } : {}),
          ...(part.providerExecuted === true ? { providerExecuted: true } : {}),
        });
        break;
      }

      case "tool-error":
        pushPrivateArray(toolResults, {
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          result: part.error,
          isError: true,
          ...(part.providerExecuted === true ? { providerExecuted: true } : {}),
        });
        break;

      case "finish":
        finishReason = part.finishReason ?? null;
        usage = streamUsageToGenerateUsage(part.totalUsage);
        providerMetadata = part.providerMetadata;
        break;
    }
  }

  const finalToolCalls = [...toolCalls.values()];

  return {
    text,
    ...(reasoning ? { reasoning } : {}),
    ...(finalToolCalls.length > 0 ? { toolCalls: finalToolCalls } : {}),
    ...(toolResults.length > 0 ? { toolResults } : {}),
    usage,
    finishReason,
    ...(providerMetadata === undefined ? {} : { providerMetadata }),
  };
}

function materializeProviderJsonField(value: unknown): unknown {
  return value === undefined ? undefined : cloneStructured(snapshotProviderJsonValue(value, {
    dropUndefinedMembers: true,
  }));
}

function generateUsageToStreamUsage(usage: DirectGenerateUsage) {
  const { totalTokens, ...totalUsage } = usage;
  const recomputedTotal = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  return totalTokens !== undefined && totalTokens !== recomputedTotal
    ? { ...totalUsage, totalTokens }
    : totalUsage;
}

function materializeRuntimeStreamPart(part: unknown): unknown {
  if (!part || typeof part !== "object") return part;
  const label = "Provider stream part";
  const read = (key: string, required = false) => readOwnDataProperty(part, key, label, required);
  const optional = (key: string, value = read(key)) => value === undefined ? {} : { [key]: value };
  const type = read("type", true);
  if (typeof type !== "string") return { type };

  if (ReflectApply(StringPrototypeStartsWith, type, ["data-"]) === true) {
    return { type, data: materializeProviderJsonField(read("data")) };
  }

  switch (type) {
    case "text-delta": {
      const delta = read("delta");
      return { type, text: typeof delta === "string" ? delta : read("text") };
    }
    case "reasoning-start":
      return { type, id: read("id") };
    case "reasoning-delta":
      return { type, id: read("id"), delta: read("delta") };
    case "reasoning-end":
      return {
        type,
        id: read("id"),
        ...optional("signature"),
        ...optional("redactedData"),
      };
    case "tool-input-start":
      return {
        type,
        id: read("id"),
        toolName: read("toolName"),
        ...optional("providerExecuted"),
        ...optional("dynamic"),
      };
    case "tool-input-delta":
      return { type, id: read("id"), delta: read("delta") };
    case "tool-input-end":
      return { type, id: read("id") };
    case "tool-input-available":
    case "tool-call":
      return {
        type,
        ...optional("toolCallId"),
        ...optional("id"),
        toolName: read("toolName"),
        input: materializeProviderJsonField(read("input")),
        ...optional("providerExecuted"),
        ...optional("dynamic"),
      };
    case "tool-result":
      return {
        type,
        toolCallId: read("toolCallId"),
        toolName: read("toolName"),
        ...optional("output", materializeProviderJsonField(read("output"))),
        ...optional("result", materializeProviderJsonField(read("result"))),
        ...optional("error"),
        ...optional("input", materializeProviderJsonField(read("input"))),
        ...optional("providerExecuted"),
        ...optional("dynamic"),
        ...optional("preliminary"),
        ...optional("isError"),
      };
    case "tool-error":
      return {
        type,
        toolCallId: read("toolCallId"),
        toolName: read("toolName"),
        ...optional("error"),
        ...optional("input", materializeProviderJsonField(read("input"))),
        ...optional("providerExecuted"),
        ...optional("dynamic"),
        ...optional("preliminary"),
        ...optional("isError"),
      };
    case "error":
      return { type, error: read("error") };
    case "finish":
      break;
    default:
      return { type };
  }

  const usage = normalizeUsage(materializeProviderJsonField(read("usage"))) ??
    normalizeUsage(materializeProviderJsonField(read("totalUsage")));
  const providerMetadata = materializeProviderJsonField(read("providerMetadata"));
  return {
    type: "finish",
    finishReason: normalizeFinishReason(read("finishReason")),
    ...(providerMetadata === undefined ? {} : { providerMetadata }),
    ...(usage ? { totalUsage: generateUsageToStreamUsage(usage) } : {}),
  };
}

function materializeProviderStreamPart(part: unknown): unknown {
  try {
    const materializedPart = materializeRuntimeStreamPart(part);
    if (
      typeof materializedPart === "object" && materializedPart !== null &&
      (materializedPart as { type?: unknown }).type === "error"
    ) {
      throw createRuntimeProviderStreamFailure(
        (materializedPart as { error?: unknown }).error,
      );
    }
    return materializedPart;
  } catch (error) {
    throw createRuntimeProviderStreamFailure(error);
  }
}

function observeProviderStreamSourceFailures(
  stream: ReadableStream<unknown>,
  observeFailure: (error: unknown) => Promise<never>,
): ReadableStream<unknown> {
  const reader = getPrivateStreamReader(stream);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    reader.releaseLock();
  };

  return createPrivateReadableStream<unknown>({
    async pull(controller) {
      try {
        const part = await reader.read();
        if (part.done) {
          closePrivateStream(controller);
          release();
          return;
        }
        enqueuePrivateStream(controller, materializeProviderStreamPart(part.value));
      } catch (error) {
        const providerFailure = createRuntimeProviderStreamFailure(error);
        void (async () => {
          try {
            await reader.cancel();
          } catch {
            // Provider cleanup cannot replace or delay the terminal provider error.
          } finally {
            release();
          }
        })();
        try {
          await observeFailure(providerFailure);
        } catch (observedError) {
          errorPrivateStream(controller, observedError);
        }
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        release();
      }
    },
  });
}

function inputLimit(options: DirectTextOptions, tools: ModelCallTool[] | undefined) {
  return options.maxStepOutputTokens !== undefined && tools
    ? createStreamedToolInputLimit(
      options.maxStepOutputTokens,
      tools,
      options.model.runtimeCapabilities?.streamRequiresFinish === true ||
        options.model.runtimeCapabilities?.toolCallStreamRequiresFinish === true,
    )
    : undefined;
}

type ToolInputLimit = ReturnType<typeof createStreamedToolInputLimit>;

function recoverProviderTruncation(error: unknown, checkInput?: ToolInputLimit) {
  if (!checkInput) throw error;
  const wrapped = readRuntimeProviderStreamFailureCause(error);
  const cause = wrapped.found ? wrapped.cause : error;
  if (!(cause instanceof ProviderOutputTruncatedError)) throw error;
  const rejection = checkInput(cause);
  if (!rejection) throw error;
  return rejection;
}

async function* mapReadableStream(
  stream: ReadableStream<unknown>,
  checkInput?: ToolInputLimit,
): AsyncIterable<unknown> {
  const reader = stream.getReader();
  let completed = false;
  let cleanupContinuesInBackground = false;
  let writing = false;
  const activity = (active: boolean) => ({
    type: "data-veryfront.tool_input_activity",
    data: { active },
  });

  const cancel = () => {
    if (cleanupContinuesInBackground) return;
    // Cleanup may stall. Only cancel this provider attempt, leaving the run live.
    cleanupContinuesInBackground = true;
    void reader.cancel().catch(() => {}).finally(() => reader.releaseLock());
  };

  try {
    while (true) {
      const part = await reader.read();
      if (part.done) {
        completed = true;
        if (writing) yield activity(false);
        return;
      }
      const value = materializeProviderStreamPart(part.value) as RuntimeStreamPart;
      const rejection = checkInput?.(value);
      if (rejection && value.type !== "finish") cancel();
      // Announce only the aggregate state. Tool identities and arguments remain provisional.
      const active = !rejection && checkInput?.isWriting() === true;
      if (writing !== active) {
        writing = active;
        yield activity(active);
      }
      if (!rejection) {
        yield value;
        continue;
      }
      yield* rejection;
      if (cleanupContinuesInBackground) return;
    }
  } catch (error) {
    cancel();
    if (writing) yield activity(false);
    yield* recoverProviderTruncation(error, checkInput);
  } finally {
    if (!cleanupContinuesInBackground) {
      try {
        if (!completed) await reader.cancel();
      } finally {
        reader.releaseLock();
      }
    }
  }
}

async function* textDeltasFromStream(stream: ReadableStream<unknown>): AsyncIterable<string> {
  for await (const materializedPart of getPrivateAsyncIterator(mapReadableStream(stream))) {
    if (
      typeof materializedPart === "object" && materializedPart !== null &&
      (materializedPart as { type?: unknown }).type === "text-delta"
    ) {
      const text = (materializedPart as { text?: unknown }).text;
      if (typeof text === "string") yield text;
    }
  }
}

function snapshotDirectModelOptions(
  model: ModelRuntime,
  options: DirectModelOptions,
): DirectModelOptions {
  try {
    const binding = getRuntimeObservationWriterBinding(getActiveRunEventSinks().mandatory);
    const exactCapture = binding !== undefined && readVeryfrontCloudModelFacts(model) !== undefined;
    return snapshotModelCallProviderOptions(model, options, exactCapture);
  } catch (error) {
    if (!getActiveRunEventSinks().mandatory) throw error;
    recordErrorCount({ slug: "model-call-context-clone-failed", failure_class: "unknown" });
    throw new DurableRunEventPersistenceError(
      "Mandatory model call context event is not cloneable",
      {
        cause: error,
      },
    );
  }
}

export function generateText(options: GenerateTextOptions): PromiseLike<RuntimeGenerateTextResult> {
  return resolveDirectTools(options.tools).then(async (tools) => {
    const model = options.model;
    await settleVeryfrontCloudModel(model, options.abortSignal);
    const directOptions = snapshotDirectModelOptions(
      model,
      buildDirectModelOptions(options, tools),
    );
    const generateViaStream = shouldGenerateViaStream(model);
    const dispatchMethod = generateViaStream ? model.doStream : model.doGenerate;
    const abortSignal = directOptions.abortSignal;
    const capture = await emitModelCallContextEvent(model, directOptions);
    if (generateViaStream) {
      return observeGenerateFailure(
        () =>
          runWithModelCallCapture(
            capture,
            () =>
              ReflectApply(dispatchMethod, model, [directOptions]) as Promise<
                ModelRuntimeStreamResult
              >,
          ).then(({ stream }) => buildGenerateResultFromStream(stream, inputLimit(options, tools))),
        abortSignal,
      );
    }

    return observeGenerateFailure(() =>
      runWithModelCallCapture(
        capture,
        () =>
          ReflectApply(dispatchMethod, model, [directOptions]) as Promise<
            ModelRuntimeGenerateResult
          >,
      ).then(buildDirectGenerateResult), abortSignal);
  });
}

function streamTextInternal(
  options: StreamTextOptions,
  shouldObserveStreamFailure: boolean,
): RuntimeStreamResult {
  let observeStreamFailure = createGenerateFailureObserver(options.abortSignal);
  const directResultPromise = resolveDirectTools(options.tools).then(async (tools) => {
    const model = options.model;
    await settleVeryfrontCloudModel(model, options.abortSignal);
    const directOptions = snapshotDirectModelOptions(
      model,
      buildDirectModelOptions(options, tools),
    );
    const dispatchMethod = model.doStream;
    const dispatch = () =>
      ReflectApply(dispatchMethod, model, [directOptions]) as Promise<ModelRuntimeStreamResult>;
    observeStreamFailure = createGenerateFailureObserver(directOptions.abortSignal);
    const capture = await emitModelCallContextEvent(model, directOptions);
    try {
      const result = await runWithModelCallCapture(capture, dispatch);
      return {
        ...result,
        checkInput: inputLimit(options, tools),
        stream: shouldObserveStreamFailure
          ? observeProviderStreamSourceFailures(result.stream, observeStreamFailure)
          : result.stream,
      };
    } catch (error) {
      if (!shouldObserveStreamFailure) throw error;
      return await observeStreamFailure(error);
    }
  });
  // Guard against an unhandled rejection when a branch is consumed lazily (or a
  // branch is never consumed at all) and doStream rejects.
  directResultPromise.catch(() => {});

  const hasStarted: Record<"full" | "text", boolean> = { full: false, text: false };
  let mode: "full" | "text" | "dual" | null = null;
  let branches: [ReadableStream<unknown>, ReadableStream<unknown>] | null = null;

  const acquire = async (branch: "full" | "text"): Promise<ReadableStream<unknown>> => {
    hasStarted[branch] = true;
    const { stream } = await directResultPromise;

    if (mode === null) {
      if (hasStarted.full && hasStarted.text) {
        branches = stream.tee();
        mode = "dual";
      } else {
        // A single consumer reads the source directly, preserving backpressure
        // and allowing early cancellation without an unread tee branch.
        mode = branch;
      }
    }

    if (mode === "dual" && branches !== null) {
      return branch === "full" ? branches[0] : branches[1];
    }
    if (mode === branch) return stream;

    throw new Error("fullStream and textStream must start consumption concurrently");
  };

  return {
    fullStream: (async function* () {
      yield* getPrivateAsyncIterator(
        mapReadableStream(await acquire("full"), (await directResultPromise).checkInput),
      );
    })(),
    textStream: (async function* () {
      yield* getPrivateAsyncIterator(textDeltasFromStream(await acquire("text")));
    })(),
  };
}

export function streamText(options: StreamTextOptions): RuntimeStreamResult {
  return streamTextInternal(options, true);
}

export function streamTextForObservedAgentRuntime(options: StreamTextOptions): RuntimeStreamResult {
  return streamTextInternal(options, false);
}

export function embed(options: EmbedOptions) {
  return options.model.doEmbed({
    values: [options.value],
    abortSignal: options.abortSignal,
  }).then((result) => {
    assertValidEmbeddingVectors(result.embeddings, 1);
    return {
      embedding: result.embeddings[0]!,
      embeddings: result.embeddings,
      usage: result.usage,
      rawResponse: result.rawResponse,
      warnings: result.warnings ?? [],
    };
  });
}

export function embedMany(options: EmbedManyOptions) {
  const values = [...options.values];
  const expectedCount = values.length;
  return options.model.doEmbed({
    values,
    abortSignal: options.abortSignal,
  }).then((result) => {
    assertValidEmbeddingVectors(result.embeddings, expectedCount);
    return {
      embeddings: result.embeddings,
      usage: result.usage,
      rawResponse: result.rawResponse,
      warnings: result.warnings ?? [],
    };
  });
}

function assertValidEmbeddingVectors(
  value: unknown,
  expectedCount: number,
): asserts value is number[][] {
  if (!ArrayIsArray(value) || value.length !== expectedCount) {
    throw new TypeError("Embedding runtime returned invalid vectors");
  }
  let dimension: number | undefined;
  for (const vector of value) {
    if (!ArrayIsArray(vector) || vector.length === 0) {
      throw new TypeError("Embedding runtime returned invalid vectors");
    }
    if (dimension === undefined) dimension = vector.length;
    else if (vector.length !== dimension) {
      throw new TypeError("Embedding runtime returned invalid vectors");
    }
    for (const component of vector) {
      if (typeof component !== "number" || !Number.isFinite(component)) {
        throw new TypeError("Embedding runtime returned invalid vectors");
      }
    }
  }
}

/** Compute cosine similarity between two numeric vectors. */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) {
    return 0;
  }

  let scaleA = 0;
  let scaleB = 0;

  for (let i = 0; i < a.length; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (!Number.isFinite(av) || !Number.isFinite(bv)) return 0;
    scaleA = Math.max(scaleA, Math.abs(av));
    scaleB = Math.max(scaleB, Math.abs(bv));
  }
  if (scaleA === 0 || scaleB === 0) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = (a[i] ?? 0) / scaleA;
    const bv = (b[i] ?? 0) / scaleB;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }

  const similarity = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Number.isFinite(similarity) ? Math.max(-1, Math.min(1, similarity)) : 0;
}
