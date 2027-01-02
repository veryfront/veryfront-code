import {
  filterPrivateArray,
  mapPrivateArray,
  pushPrivateArray,
} from "#veryfront/security/private-array.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import type {
  ChatStreamState,
  StreamingToolResult,
} from "#veryfront/agent/runtime/chat-stream-handler.ts";
import { stringifyToolError } from "#veryfront/agent/runtime/error-utils.ts";
import type { ChatStreamEvent } from "#veryfront/chat/protocol.ts";
import type {
  StreamLifecycleFrame,
  StreamSnapshot,
  StreamToolSnapshot,
  StreamUsage,
} from "./types.ts";

interface LiveAdapterToolState {
  toolName: string;
  dynamic?: boolean;
  deltas: string[];
  announced: boolean;
  observedFromResult?: true;
}

export function createStreamLifecycleLiveAdapter(
  input: { textPartId?: string; privateToolCallAdmissions?: boolean },
) {
  const tools = createPrivateMap<string, LiveAdapterToolState>();
  let activeTextPartId: string | undefined;
  let nextTextSegmentIndex = 0;
  const openTextPartId = (eventId: string | undefined): string => {
    activeTextPartId = input.textPartId === undefined
      ? eventId ?? "text"
      : nextTextSegmentIndex === 0
      ? input.textPartId
      : `${input.textPartId}:${nextTextSegmentIndex}`;
    nextTextSegmentIndex += 1;
    return activeTextPartId;
  };
  return {
    encode(frame: StreamLifecycleFrame): ChatStreamEvent[] {
      if (frame.class === "diagnostic") return [];
      if (frame.class === "telemetry") {
        return frame.event.type === "tool_input_status"
          ? [{
            type: "data-tool-call-status",
            data: {
              toolCallId: frame.event.toolCallId,
              toolCallName: frame.event.toolCallName,
              status: frame.event.status,
            },
          } as ChatStreamEvent]
          : [];
      }
      const event = frame.event;
      switch (event.type) {
        case "text_start":
          return [{
            type: "text-start",
            id: openTextPartId(event.id),
          }];
        case "text_content":
          return [{
            type: "text-delta",
            id: activeTextPartId ?? openTextPartId(event.id),
            delta: event.delta,
          }];
        case "text_end": {
          const id = activeTextPartId ?? input.textPartId ?? event.id ?? "text";
          activeTextPartId = undefined;
          return [{
            type: "text-end",
            id,
          }];
        }
        case "reasoning_start":
          return [{ type: "reasoning-start", id: event.id }];
        case "reasoning_content":
          return [{ type: "reasoning-delta", id: event.id, delta: event.delta }];
        case "reasoning_end":
          return [{
            type: "reasoning-end",
            id: event.id,
            ...(event.signature ? { signature: event.signature } : {}),
            ...(event.redactedData ? { redactedData: event.redactedData } : {}),
          }];
        case "tool_input_start": {
          // The legacy stream defers tool announcement until the input
          // commits, then replays buffered deltas before the available event.
          tools.set(event.toolCallId, {
            toolName: event.toolName,
            ...(event.dynamic ? { dynamic: true } : {}),
            deltas: [],
            announced: false,
            ...(event.observedFromResult ? { observedFromResult: true } : {}),
          });
          return [];
        }
        case "tool_input_content": {
          const tool = tools.get(event.toolCallId);
          if (tool) pushPrivateArray(tool.deltas, event.delta);
          return [];
        }
        case "tool_input_ready": {
          const tool = tools.get(event.toolCallId);
          const dynamic = event.dynamic ?? tool?.dynamic;
          const events: ChatStreamEvent[] = [];
          if (!tool?.announced && event.announced !== true) {
            pushPrivateArray(events, {
              type: "tool-input-start",
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              ...(input.privateToolCallAdmissions && tool?.observedFromResult
                ? { privateObservedToolResult: true }
                : {}),
              ...(dynamic ? { dynamic: true } : {}),
            });
            for (let index = 0; tool && index < tool.deltas.length; index++) {
              pushPrivateArray(events, {
                type: "tool-input-delta",
                toolCallId: event.toolCallId,
                inputTextDelta: tool.deltas[index]!,
              });
            }
            if (tool) tool.announced = true;
            else {
              tools.set(event.toolCallId, {
                toolName: event.toolName,
                ...(dynamic ? { dynamic: true } : {}),
                deltas: [],
                announced: true,
              });
            }
          }
          pushPrivateArray(events, {
            type: "tool-input-available",
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            input: event.input,
            ...(event.providerExecuted !== undefined
              ? { providerExecuted: event.providerExecuted }
              : {}),
            ...(dynamic ? { dynamic: true } : {}),
          });
          tools.delete(event.toolCallId);
          return events;
        }
        case "tool_input_rejected": {
          const { toolCallId, toolName } = event;
          const tool = tools.get(toolCallId);
          tools.delete(toolCallId);
          if (event.reason === "unavailable") return [];
          const events: ChatStreamEvent[] = [];
          if (event.errorText !== undefined && !tool?.announced) {
            pushPrivateArray(events, {
              type: "tool-input-start",
              toolCallId,
              toolName,
              ...(tool?.dynamic ? { dynamic: true } : {}),
            });
          }
          pushPrivateArray(events, {
            type: "tool-input-error",
            toolCallId,
            toolName,
            input: null,
            errorText: event.errorText ?? "Tool input was rejected before handoff",
          });
          return events;
        }
        case "provider_tool_start":
          return [];
        case "provider_tool_result":
          if (event.preliminary === true) return [];
          return event.isError
            ? [{
              type: "tool-output-error",
              toolCallId: event.toolCallId,
              errorText: stringifyToolError(event.output),
              providerExecuted: true,
              ...(event.dynamic ? { dynamic: true } : {}),
            }]
            : [{
              type: "tool-output-available",
              toolCallId: event.toolCallId,
              output: event.output,
              providerExecuted: true,
              ...(event.dynamic ? { dynamic: true } : {}),
              ...(event.preliminary !== undefined ? { preliminary: event.preliminary } : {}),
            }];
        case "provider_tool_denied":
          return [{ type: "tool-output-denied", toolCallId: event.toolCallId }];
        case "provider_tool_cancelled":
          return [{
            type: "tool-output-error",
            toolCallId: event.toolCallId,
            errorText: "Provider tool execution was cancelled",
            providerExecuted: true,
          }];
        case "custom":
          return [{
            type: `data-${event.name}`,
            data: event.data,
          } as ChatStreamEvent];
        case "message_start":
        case "step_start":
        case "step_finish":
        case "usage":
          return [];
      }
    },
  };
}

export function toLegacyRuntimeUsage(
  usage: StreamUsage,
): ChatStreamState["usage"] {
  const { inputTokens, outputTokens, ...rest } = usage;
  return {
    promptTokens: inputTokens,
    completionTokens: outputTokens,
    ...rest,
  };
}

function isAvailableTool(tool: StreamToolSnapshot): boolean {
  return tool.rejectionReason !== "unavailable";
}

function hasLocalInputError(tool: StreamToolSnapshot): boolean {
  return tool.phase === "input_rejected" && tool.error !== undefined;
}

function isInputAvailable(tool: StreamToolSnapshot): boolean {
  if (hasLocalInputError(tool)) return true;
  return tool.phase !== "input_open" &&
    tool.phase !== "input_streaming" &&
    tool.phase !== "input_rejected";
}

export function hasTerminalToolResult(tool: StreamToolSnapshot): boolean {
  if (hasLocalInputError(tool)) return true;
  return tool.providerExecuted === true && (
    tool.phase === "succeeded" ||
    tool.phase === "failed" ||
    tool.phase === "denied" ||
    tool.phase === "cancelled"
  );
}

export function applyLifecycleSnapshotToChatStreamState(
  state: ChatStreamState,
  snapshot: Readonly<StreamSnapshot>,
): void {
  state.accumulatedText = snapshot.accumulatedText;
  state.reasoningParts = mapPrivateArray(
    snapshot.reasoning,
    (part) => ({ __proto__: null, ...part }),
  );
  state.finishReason = snapshot.finishReason;
  state.providerMetadata = snapshot.providerMetadata;
  state.toolCalls = createPrivateMap();
  const availableTools = filterPrivateArray(snapshot.tools, isAvailableTool);
  for (let index = 0; index < availableTools.length; index++) {
    const tool = availableTools[index]!;
    state.toolCalls.set(tool.id, {
      id: tool.id,
      name: tool.name,
      arguments: tool.inputText,
      inputDeltas: mapPrivateArray(tool.inputDeltas, (delta) => delta),
      inputAnnounced: isInputAvailable(tool),
      inputAvailable: isInputAvailable(tool),
      ...(tool.providerExecuted !== undefined ? { providerExecuted: tool.providerExecuted } : {}),
      ...(tool.dynamic !== undefined ? { dynamic: tool.dynamic } : {}),
    });
  }
  state.toolResults = mapPrivateArray(
    filterPrivateArray(snapshot.tools, hasTerminalToolResult),
    (tool): StreamingToolResult => ({
      toolCallId: tool.id,
      toolName: tool.name,
      ...(tool.output !== undefined ? { output: tool.output } : {}),
      ...(tool.error !== undefined ? { error: tool.error } : {}),
      providerExecuted: tool.providerExecuted === true,
      ...(tool.dynamic !== undefined ? { dynamic: tool.dynamic } : {}),
      ...(tool.preliminary !== undefined ? { preliminary: tool.preliminary } : {}),
    }),
  );
  state.suppressedToolCalls = mapPrivateArray(
    filterPrivateArray(snapshot.tools, (tool) => tool.rejectionReason === "unavailable"),
    (tool) => ({ id: tool.id, name: tool.name }),
  );
  state.usage = toLegacyRuntimeUsage(snapshot.usage);
}
