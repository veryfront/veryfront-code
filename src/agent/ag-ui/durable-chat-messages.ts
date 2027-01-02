/** Messages of a saved chat, in the form the chat UI and the agent runtime read. */
import type { SavedChatMessage } from "#veryfront/chat/backend/types.ts";
import { toRecord } from "#veryfront/chat/part-field-access.ts";
import type { AgUiRequest } from "./host-support.ts";

type ChatPart = AgUiRequest["messages"][number]["parts"][number];

const FAILED_STATUSES: readonly string[] = ["error", "failed", "cancelled", "stopped"];

/** Whether a reply ended without an answer, so its message may be sent again. */
export function isFailedReply(message: Pick<SavedChatMessage, "status">): boolean {
  return FAILED_STATUSES.includes(message.status);
}

/**
 * Parts of a new user message to store, or `null` when a part cannot be stored. A user message
 * holds only text and files, so a client cannot write a tool result into the history.
 */
export function toStoredUserParts(parts: readonly ChatPart[]): ChatPart[] | null {
  const stored: ChatPart[] = [];
  for (const part of parts) {
    if (part.type === "text") stored.push({ type: "text", text: part.text });
    else if (
      (part.type === "file" || part.type === "image") && typeof part.url === "string" &&
      typeof part.mediaType === "string"
    ) {
      stored.push({
        type: "file",
        media_type: part.mediaType,
        url: part.url,
        ...(typeof part.filename === "string" ? { filename: part.filename } : {}),
      });
    } else return null;
  }
  return stored.length > 0 ? stored : null;
}

/** Stored parts as chat UI parts. A tool call and its result become one part. */
export function toChatParts(message: SavedChatMessage): ChatPart[] {
  const results = new Map<unknown, Record<string, unknown>>();
  for (const part of message.parts) {
    if (part.type === "tool_result") results.set(part.tool_call_id, part);
  }
  const running = message.status === "pending" || message.status === "streaming";
  return message.parts.flatMap((part): ChatPart[] => {
    switch (part.type) {
      case "text":
      case "reasoning":
        return [{ type: part.type, text: part.text }];
      case "image":
      case "file":
        return [{
          type: "file",
          mediaType: part.media_type,
          url: part.url,
          ...(part.filename ? { filename: part.filename } : {}),
        }];
      case "citation":
        return part.url
          ? [{ type: "source-url", sourceId: part.source_id, url: part.url, title: part.title }]
          : [];
      case "source_document":
        return [{
          type: "source-document",
          sourceId: part.source_id,
          mediaType: part.media_type,
          title: part.title ?? part.source_id,
        }];
      case "tool_call":
        return [toToolPart(part, results.get(part.id), running)];
      default:
        return [];
    }
  });
}

function toToolPart(
  part: ChatPart,
  result: Record<string, unknown> | undefined,
  running: boolean,
): ChatPart {
  const call = {
    type: `tool-${part.name}`,
    toolCallId: part.id,
    toolName: part.name,
    input: toRecord(part.input),
  };
  if (!result) {
    return running
      ? { ...call, state: "input-available" }
      // A model refuses a history in which a call has no result.
      : { ...call, state: "output-error", errorText: "The tool call was stopped" };
  }
  const output = result.output ?? null;
  if (result.is_error !== true) return { ...call, state: "output-available", output };
  const errorText = typeof output === "string" ? output : JSON.stringify(output ?? "Tool error");
  return { ...call, state: "output-error", errorText };
}
