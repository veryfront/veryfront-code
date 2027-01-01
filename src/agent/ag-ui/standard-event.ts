import { resolveAgUiEventPayload } from "#veryfront/internal-agents/ag-ui-sse.ts";
import { nativeRunEventStoredTypesByWireName } from "./native-run-events.ts";
import { agUiSseEventTypes } from "./sse-parser.ts";

const encoder = new TextEncoder();

/** Identity the AG-UI protocol requires on the terminal frame of a run. */
export interface StandardAgUiRun {
  threadId: string;
  runId: string;
}

/** SSE wire names of the events AG-UI defines, with the `type` each one carries. */
const STANDARD_TYPES: ReadonlyMap<string, string> = new Map([
  ["RunStarted", agUiSseEventTypes.runStarted],
  ["RunFinished", agUiSseEventTypes.runFinished],
  ["RunError", agUiSseEventTypes.runError],
  ["StepStarted", agUiSseEventTypes.stepStarted],
  ["StepFinished", agUiSseEventTypes.stepFinished],
  ["StateSnapshot", agUiSseEventTypes.stateSnapshot],
  ["MessagesSnapshot", agUiSseEventTypes.messagesSnapshot],
  ["TextMessageStart", agUiSseEventTypes.textMessageStart],
  ["TextMessageContent", agUiSseEventTypes.textMessageContent],
  ["TextMessageEnd", agUiSseEventTypes.textMessageEnd],
  ["ReasoningMessageStart", agUiSseEventTypes.reasoningMessageStart],
  ["ReasoningMessageContent", agUiSseEventTypes.reasoningMessageContent],
  ["ReasoningMessageEnd", agUiSseEventTypes.reasoningMessageEnd],
  ["ToolCallStart", agUiSseEventTypes.toolCallStart],
  ["ToolCallArgs", agUiSseEventTypes.toolCallArgs],
  ["ToolCallEnd", agUiSseEventTypes.toolCallEnd],
  ["ToolCallResult", agUiSseEventTypes.toolCallResult],
  ["Custom", agUiSseEventTypes.custom],
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? null);
}

function readToolCall(part: Record<string, unknown>): Record<string, unknown> | undefined {
  const type = part.type;
  if (typeof type !== "string" || type === "tool-result" || type === "tool_result") {
    return undefined;
  }
  // A part that holds its own result has no separate AG-UI tool message. Leave
  // it in `parts` only, so a client never resends a call without its result.
  if ("output" in part || "errorText" in part) return undefined;
  const isCall = type === "tool_call" || type === "dynamic-tool" || type.startsWith("tool-");
  const id = part.toolCallId ?? part.id;
  const name = part.toolName ?? part.name;
  if (!isCall || typeof id !== "string" || typeof name !== "string") return undefined;
  return {
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(part.args ?? part.input ?? {}) },
  };
}

/** Describe an attachment part as an AG-UI media block. */
function readMediaBlock(part: Record<string, unknown>): Record<string, unknown> | undefined {
  const { type, url, mediaType } = part;
  if ((type !== "image" && type !== "file") || typeof url !== "string" || !url) return undefined;
  const mimeType = typeof mediaType === "string" ? mediaType : undefined;
  const family = type === "image" ? "image" : mimeType?.split("/", 1)[0]?.toLowerCase() ?? "";
  const inline = /^data:([^;,]+)[^,]*;base64,/i.exec(url);
  return {
    type: ["image", "audio", "video"].includes(family) ? family : "document",
    source: inline
      ? { type: "data", value: url.slice(inline[0].length), mimeType: mimeType ?? inline[1] }
      : { type: "url", value: url, ...(mimeType ? { mimeType } : {}) },
  };
}

/** Text blocks and attachments in order, or `undefined` for a message of text only. */
function readMultimodalContent(
  parts: readonly Record<string, unknown>[],
): Record<string, unknown>[] | undefined {
  let hasMedia = false;
  const blocks = parts.flatMap((part) => {
    if (part.type === "text" && typeof part.text === "string") {
      return [{ type: "text", text: part.text }];
    }
    const media = readMediaBlock(part);
    if (media) hasMedia = true;
    return media ? [media] : [];
  });
  return hasMedia ? blocks : undefined;
}

/** Add the AG-UI message fields beside the `parts` that Veryfront clients read. */
function toStandardMessage(message: unknown): unknown {
  if (!isRecord(message) || !Array.isArray(message.parts)) return message;
  const parts = message.parts.filter(isRecord);

  if (message.role === "tool") {
    const result = parts.find((part) => part.type === "tool-result" || part.type === "tool_result");
    return {
      ...message,
      toolCallId: toText(result?.toolCallId ?? result?.tool_call_id ?? message.id),
      content: toText(result?.result ?? result?.output),
    };
  }

  // AG-UI allows attachments in user messages only.
  const multimodal = message.role === "user" ? readMultimodalContent(parts) : undefined;
  if (multimodal) return { ...message, content: multimodal };

  const content = parts.flatMap((part) =>
    part.type === "text" && typeof part.text === "string" ? [part.text] : []
  ).join("");
  const toolCalls = message.role === "assistant"
    ? parts.flatMap((part) => readToolCall(part) ?? [])
    : [];
  return { ...message, content, ...(toolCalls.length > 0 ? { toolCalls } : {}) };
}

/**
 * Describe a Veryfront frame in the terms of the AG-UI protocol.
 *
 * AG-UI clients ignore the SSE `event:` line and validate the JSON payload, so
 * the payload must name its `type` and carry every field the protocol requires.
 * Fields Veryfront clients read stay in place. The one that changes form is a
 * tool result's `content`: AG-UI requires a string, which Veryfront decoders
 * already parse.
 *
 * AG-UI has no event for Veryfront's native run events. They become `CUSTOM`
 * events named after their stored type, which is how AG-UI carries extensions.
 * Their fields stay beside `value` and are never copied into it: a created
 * input request carries an answer token that must reach the wire only once.
 */
export function toStandardAgUiPayload(
  event: string,
  payload: Record<string, unknown>,
  run: StandardAgUiRun,
): Record<string, unknown> {
  const nativeType = nativeRunEventStoredTypesByWireName.get(event);
  if (nativeType) {
    return {
      ...payload,
      type: agUiSseEventTypes.custom,
      name: nativeType,
      value: "value" in payload ? payload.value : null,
    };
  }

  const type = STANDARD_TYPES.get(event);
  if (!type) return payload;

  switch (event) {
    case "RunFinished":
      return { ...payload, type, threadId: run.threadId, runId: run.runId };
    case "MessagesSnapshot":
      return {
        ...payload,
        type,
        messages: Array.isArray(payload.messages) ? payload.messages.map(toStandardMessage) : [],
      };
    case "ToolCallResult": {
      const result = Object.hasOwn(payload, "content") ? payload.content : payload.result;
      return {
        ...payload,
        type,
        messageId: `${payload.toolCallId}:result`,
        role: "tool",
        content: toText(result),
      };
    }
    default:
      return { ...payload, type };
  }
}

/** Encode one SSE frame that both Veryfront and AG-UI clients can read. */
export function formatStandardAgUiEvent(
  event: string,
  payload: Record<string, unknown>,
  run: StandardAgUiRun,
): Uint8Array {
  const data = toStandardAgUiPayload(event, resolveAgUiEventPayload(event, payload), run);
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
