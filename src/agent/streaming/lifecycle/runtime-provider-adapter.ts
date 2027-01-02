import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { isDynamicTool } from "#veryfront/agent/runtime/tool-helpers.ts";
import { readToolInputRejection } from "#veryfront/agent/runtime/runtime-tool-errors.ts";
import type { RuntimeStreamPart } from "#veryfront/agent/runtime/runtime-tool-types.ts";
import {
  pickDefinedUsageFields,
  RUNTIME_USAGE_OPTIONAL_TAIL_FIELDS,
} from "#veryfront/provider/runtime-usage.ts";
import {
  getToolResultError,
  hasToolExecutionErrorMarker,
  isIntegrationAuthenticationActionResult,
  isProviderToolResultError,
} from "#veryfront/tool/result.ts";
import { resolveKnownProviderTerminalError } from "../stream-outcome.ts";
import { mergeToolCallInput } from "../tool-input.ts";
import { parseCanonicalToolInput } from "./tool-input.ts";
import type {
  StreamProviderAdapter,
  StreamProviderError,
  StreamSignal,
  StreamSnapshot,
  StreamToolSnapshot,
  StreamUsage,
} from "./types.ts";

const hasOwn = Object.hasOwn;
const isArray = Array.isArray;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isRetryableProviderError(error: unknown): boolean {
  return isRecord(error) && error.retryable === true;
}

export interface RuntimeStreamProviderOptions {
  availableToolNames: ReadonlySet<string> | null;
  providerExecutedToolNames: ReadonlySet<string>;
  /** Configured tools to flag as dynamic beyond the project registry. */
  dynamicToolNames?: ReadonlySet<string>;
}

export function decodeRuntimeStreamPart(
  part: unknown,
  snapshot: Readonly<StreamSnapshot>,
  options: RuntimeStreamProviderOptions,
): readonly StreamSignal[] {
  if (
    !part || typeof part !== "object" ||
    typeof (part as { type?: unknown }).type !== "string"
  ) {
    return [{
      kind: "diagnostic_candidate",
      candidate: { kind: "unknown_runtime_part", value: { partType: typeof part } },
    }];
  }
  const rawType = (part as { type: string }).type;
  const typed = part as RuntimeStreamPart;
  if (typed.type.startsWith("data-")) {
    if (typed.type === "data-tool-call-status") return [];
    const data = "data" in typed ? typed.data : undefined;
    return [{
      kind: "protocol",
      event: { type: "custom", name: typed.type.slice(5), data },
    }];
  }

  switch (typed.type) {
    case "text-delta":
      return [{
        kind: "protocol",
        event: { type: "text_content", delta: typed.text },
      }];
    case "reasoning-start":
      return [{
        kind: "protocol",
        event: { type: "reasoning_start", id: typed.id || "reasoning" },
      }];
    case "reasoning-delta":
      return [{
        kind: "protocol",
        event: {
          type: "reasoning_content",
          id: typed.id || "reasoning",
          delta: typed.delta,
        },
      }];
    case "reasoning-end":
      return [{
        kind: "protocol",
        event: {
          type: "reasoning_end",
          id: typed.id || "reasoning",
          ...(typed.signature ? { signature: typed.signature } : {}),
          ...(typed.redactedData ? { redactedData: typed.redactedData } : {}),
        },
      }];
    case "tool-input-start":
      return [toolStartSignal(typed, options)];
    case "tool-input-delta": {
      const tool = findTool(snapshot, typed.id);
      if (tool?.phase === "input_rejected") return [];
      return [{
        kind: "protocol",
        event: {
          type: "tool_input_content",
          toolCallId: typed.id,
          delta: typed.delta,
        },
      }];
    }
    case "tool-input-end":
      return toolEndSignals(typed.id, snapshot);
    case "tool-input-available":
      return toolReadySignals(
        typed.toolCallId ?? typed.id ?? "",
        typed,
        snapshot,
        options,
        { announced: true },
      );
    case "tool-call":
      return toolReadySignals(typed.toolCallId, typed, snapshot, options, {});
    case "tool-result":
      return providerToolTerminalSignals(typed, snapshot, options);
    case "tool-error":
      return providerToolTerminalSignals(typed, snapshot, options);
    case "finish":
      return [
        ...(typed.totalUsage
          ? [{
            kind: "usage" as const,
            usage: normalizeRuntimeUsage(typed.totalUsage),
          }]
          : []),
        {
          kind: "protocol" as const,
          event: {
            type: "step_finish" as const,
            finishReason: normalizeFinishReason(typed.finishReason),
            ...(typed.providerMetadata === undefined
              ? {}
              : { providerMetadata: typed.providerMetadata }),
          },
        },
      ];
    case "error":
      return [{
        kind: "provider_error",
        error: classifyRuntimeProviderError(typed.error),
      }];
    default:
      return [{
        kind: "diagnostic_candidate",
        candidate: { kind: "unknown_runtime_part", value: { partType: rawType } },
      }];
  }
}

export function createRuntimeStreamProviderAdapter(input: {
  open(signal: AbortSignal): AsyncIterable<unknown>;
  options: RuntimeStreamProviderOptions;
}): StreamProviderAdapter<unknown> {
  return {
    open: input.open,
    isProviderActivity: (part) => !isRecord(part) || part.type !== "data-tool-call-status",
    decode: (part, snapshot) => decodeRuntimeStreamPart(part, snapshot, input.options),
    classifyError: (error) => classifyRuntimeProviderError(error),
  };
}

export function classifyRuntimeProviderError(
  error: unknown,
): StreamProviderError {
  const known = resolveKnownProviderTerminalError(error);
  if (known) {
    return {
      code: known.code,
      publicMessage: known.message,
      retryable: isRetryableProviderError(error),
      terminal: true,
      ...(known.limit ? { limit: known.limit } : {}),
    };
  }
  return {
    code: "PROVIDER_STREAM_ERROR",
    publicMessage: "Provider stream failed",
    retryable: true,
    terminal: false,
  };
}

function findTool(
  snapshot: Readonly<StreamSnapshot>,
  toolCallId: string,
): StreamToolSnapshot | undefined {
  for (let index = 0; index < snapshot.tools.length; index++) {
    if (!hasOwn(snapshot.tools, index)) continue;
    const tool = snapshot.tools[index]!;
    if (tool.id === toolCallId) return tool;
  }
  return undefined;
}

function isToolAvailable(
  toolName: string,
  options: RuntimeStreamProviderOptions,
): boolean {
  return options.availableToolNames === null ||
    options.availableToolNames.has(toolName);
}

function resolveProviderExecuted(
  explicit: boolean | undefined,
  toolName: string,
  options: RuntimeStreamProviderOptions,
): boolean | undefined {
  if (explicit !== undefined) return explicit;
  return options.providerExecutedToolNames.has(toolName) ? true : undefined;
}

function resolveDynamic(
  explicit: boolean | undefined,
  toolName: string,
  options: RuntimeStreamProviderOptions,
): boolean | undefined {
  if (explicit !== undefined) return explicit;
  return options.dynamicToolNames?.has(toolName) || isDynamicTool(toolName) ? true : undefined;
}

function toolStartSignal(
  typed: Extract<RuntimeStreamPart, { type: "tool-input-start" }>,
  options: RuntimeStreamProviderOptions,
): StreamSignal {
  if (!isToolAvailable(typed.toolName, options)) {
    return {
      kind: "protocol",
      event: {
        type: "tool_input_rejected",
        toolCallId: typed.id,
        toolName: typed.toolName,
        reason: "unavailable",
      },
    };
  }
  const providerExecuted = resolveProviderExecuted(
    typed.providerExecuted,
    typed.toolName,
    options,
  );
  const dynamic = resolveDynamic(typed.dynamic, typed.toolName, options);
  return {
    kind: "protocol",
    event: {
      type: "tool_input_start",
      toolCallId: typed.id,
      toolName: typed.toolName,
      ...(providerExecuted !== undefined ? { providerExecuted } : {}),
      ...(dynamic ? { dynamic: true } : {}),
    },
  };
}

function toolEndSignals(
  toolCallId: string,
  snapshot: Readonly<StreamSnapshot>,
): readonly StreamSignal[] {
  const tool = findTool(snapshot, toolCallId);
  if (!tool) {
    return [{
      kind: "diagnostic_candidate",
      candidate: {
        kind: "unknown_runtime_part",
        value: { partType: "tool-input-end" },
      },
    }];
  }
  if (tool.phase !== "input_open" && tool.phase !== "input_streaming") {
    return [];
  }
  const parsed = parseCanonicalToolInput(tool.inputText);
  if (parsed.ok) {
    return [{
      kind: "protocol",
      event: {
        type: "tool_input_ready",
        toolCallId,
        toolName: tool.name,
        input: parsed.value,
        ...(tool.providerExecuted !== undefined ? { providerExecuted: tool.providerExecuted } : {}),
        ...(tool.dynamic ? { dynamic: true } : {}),
      },
    }];
  }
  return [{
    kind: "protocol",
    event: {
      type: "tool_input_rejected",
      toolCallId,
      toolName: tool.name,
      reason: parsed.reason,
    },
  }];
}

function toolReadySignals(
  toolCallId: string,
  typed: Extract<
    RuntimeStreamPart,
    { type: "tool-input-available" } | { type: "tool-call" }
  >,
  snapshot: Readonly<StreamSnapshot>,
  options: RuntimeStreamProviderOptions,
  presentation: { announced?: boolean },
): readonly StreamSignal[] {
  if (toolCallId.length === 0) {
    return [{
      kind: "diagnostic_candidate",
      candidate: {
        kind: "unknown_runtime_part",
        value: { partType: typed.type },
      },
    }];
  }
  if (!isToolAvailable(typed.toolName, options)) {
    const prior = findTool(snapshot, toolCallId);
    if (prior?.phase === "input_rejected") return [];
    return [{
      kind: "protocol",
      event: {
        type: "tool_input_rejected",
        toolCallId,
        toolName: typed.toolName,
        reason: "unavailable",
      },
    }];
  }
  const prior = findTool(snapshot, toolCallId);
  if (prior?.phase === "input_rejected") return [];
  const streamed = prior?.inputText ?? "";
  const finalText = typeof typed.input === "string"
    ? typed.input
    : privateJsonStringify(typed.input ?? {});
  const merged = mergeToolCallInput(streamed, finalText);
  const parsed = parseCanonicalToolInput(
    typeof typed.input === "object" && typed.input !== null &&
      !isArray(typed.input)
      ? typed.input
      : merged,
  );
  const providerExecuted = resolveProviderExecuted(
    typed.providerExecuted,
    typed.toolName,
    options,
  );
  const dynamic = resolveDynamic(typed.dynamic, typed.toolName, options);
  if (!parsed.ok) {
    return [{
      kind: "protocol",
      event: {
        type: "tool_input_rejected",
        toolCallId,
        toolName: typed.toolName,
        reason: parsed.reason,
      },
    }];
  }
  return [{
    kind: "protocol",
    event: {
      type: "tool_input_ready",
      toolCallId,
      toolName: typed.toolName,
      input: parsed.value,
      ...(providerExecuted !== undefined ? { providerExecuted } : {}),
      ...(dynamic ? { dynamic: true } : {}),
      ...(presentation.announced ? { announced: true } : {}),
    },
  }];
}

function providerToolTerminalSignals(
  typed: Extract<
    RuntimeStreamPart,
    { type: "tool-result" } | { type: "tool-error" }
  >,
  snapshot: Readonly<StreamSnapshot>,
  options: RuntimeStreamProviderOptions,
): readonly StreamSignal[] {
  const tool = findTool(snapshot, typed.toolCallId);
  if (tool?.phase === "input_rejected") return [];
  if (
    tool?.phase === "succeeded" || tool?.phase === "failed" ||
    tool?.phase === "denied" || tool?.phase === "cancelled"
  ) {
    return [];
  }
  const dynamic = resolveDynamic(typed.dynamic, typed.toolName, options);
  const errorText = readToolInputRejection(typed);
  if (errorText !== undefined) {
    const { toolCallId, toolName } = typed;
    const rejected: StreamSignal = {
      kind: "protocol",
      event: { type: "tool_input_rejected", toolCallId, toolName, reason: "malformed", errorText },
    };
    if (tool) return [rejected];
    const start = toolStartSignal({ type: "tool-input-start", id: toolCallId, toolName }, options);
    return isToolAvailable(toolName, options) ? [start, rejected] : [start];
  }
  const rawOutput = typed.type === "tool-error"
    ? typed.error
    : (typed.isError ?? typed.error !== undefined)
    ? typed.error ?? ("output" in typed && typed.output !== undefined ? typed.output : typed.result)
    : "output" in typed && typed.output !== undefined
    ? typed.output
    : typed.result;
  // A preliminary provider error payload is progress, as on the legacy path,
  // so its error code must not be inferred as a terminal tool error either.
  const isPreliminaryProviderError = typed.preliminary === true &&
    isProviderToolResultError(rawOutput) && !hasToolExecutionErrorMarker(rawOutput);
  const inferredToolError = typed.type === "tool-error" || isPreliminaryProviderError
    ? undefined
    : getToolResultError(rawOutput);
  const isExplicitError = (typed.type === "tool-error" || typed.isError === true ||
    (typed.preliminary !== true && isProviderToolResultError(rawOutput))) &&
    !isIntegrationAuthenticationActionResult(rawOutput);
  const isError = isExplicitError || inferredToolError !== undefined;
  const output = isError ? isExplicitError ? rawOutput : inferredToolError : rawOutput;
  const terminal: StreamSignal = {
    kind: "protocol",
    event: {
      type: "provider_tool_result",
      toolCallId: typed.toolCallId,
      toolName: typed.toolName,
      output,
      isError,
      providerExecuted: true,
      ...(dynamic ? { dynamic: true } : {}),
      ...(!isError && typed.preliminary !== undefined ? { preliminary: typed.preliminary } : {}),
    },
  };
  const start: StreamSignal = {
    kind: "protocol",
    event: {
      type: "provider_tool_start",
      toolCallId: typed.toolCallId,
      toolName: typed.toolName,
      providerExecuted: true,
    },
  };
  if (tool && tool.phase === "running") return [terminal];
  if (tool && tool.phase === "input_ready") return [start, terminal];
  const providerExecuted = resolveProviderExecuted(
    typed.providerExecuted,
    typed.toolName,
    options,
  );
  return [
    {
      kind: "protocol",
      event: {
        type: "tool_input_start",
        toolCallId: typed.toolCallId,
        toolName: typed.toolName,
        providerExecuted: true,
        ...(!tool ? { observedFromResult: true as const } : {}),
        ...(dynamic ? { dynamic: true } : {}),
      },
    },
    {
      kind: "protocol",
      event: {
        type: "tool_input_ready",
        toolCallId: typed.toolCallId,
        toolName: typed.toolName,
        input: "input" in typed && typed.input !== undefined ? typed.input : {},
        providerExecuted: true,
        ...(dynamic ? { dynamic: true } : {}),
      },
    },
    start,
    {
      kind: "diagnostic_candidate",
      candidate: {
        kind: "provider_tool_input_synthesized",
        value: {
          partType: typed.type,
          explicitProviderExecuted: providerExecuted === true,
        },
      },
    },
    terminal,
  ];
}

function normalizeFinishReason(
  finishReason: string | null | undefined,
):
  | "stop"
  | "length"
  | "tool-calls"
  | "content-filter"
  | "other"
  | null {
  switch (finishReason) {
    case "stop":
    case "length":
    case "tool-calls":
    case "content-filter":
    case "other":
      return finishReason;
    case null:
    case undefined:
    case "error":
    case "unknown":
      return null;
    default:
      return "other";
  }
}

// Cached input uses its fallback below; customer charges are reported in credits.
const STREAM_USAGE_TAIL_FIELDS = RUNTIME_USAGE_OPTIONAL_TAIL_FIELDS.filter(
  (field) => field !== "cachedInputTokens",
);

function normalizeRuntimeUsage(
  usage: NonNullable<
    Extract<RuntimeStreamPart, { type: "finish" }>["totalUsage"]
  >,
): StreamUsage {
  const inputTokens = usage.inputTokens ?? 0;
  const outputTokens = usage.outputTokens ?? 0;
  const cachedInputTokens = usage.cachedInputTokens ??
    usage.cacheReadInputTokens;
  return {
    inputTokens,
    outputTokens,
    totalTokens: usage.totalTokens ?? inputTokens + outputTokens,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...pickDefinedUsageFields(usage, STREAM_USAGE_TAIL_FIELDS),
  };
}
