import { withToolApprovals } from "./tool-approval.ts";
/**
 * Message Parts Utilities
 * @module react/components/chat/utils/message-parts
 */

import type {
  ChatDynamicToolPart,
  ChatFilePart,
  ChatMessage,
  ChatMessagePart,
  ChatReasoningPart,
  ChatToolPart,
} from "#veryfront/agent/react";
import type { Source } from "../components/sources.tsx";

/** Get text content from chat message parts */
export function getTextContent(message: ChatMessage): string {
  return getTextContentFromParts(message.parts);
}

/** Get text content from a list of chat message parts. */
export function getTextContentFromParts(parts: ChatMessagePart[]): string {
  let text = "";

  for (const part of parts) {
    if (part.type === "text") text += part.text;
  }

  return text;
}

/** Check if a part is a tool part */
export function isToolPart(part: ChatMessagePart): part is ChatToolPart | ChatDynamicToolPart {
  if (part.type === "dynamic-tool") return true;
  return part.type.startsWith("tool-") && part.type !== "tool-result";
}

function isToolEvidencePart(part: ChatMessagePart): boolean {
  return isToolPart(part) || part.type === "tool-result";
}

function isNonEmptyTextPart(part: ChatMessagePart): boolean {
  return part.type === "text" && part.text.trim().length > 0;
}

/**
 * Select assistant answer parts for client rendering.
 * Tool evidence remains available, while pre-tool progress text is hidden
 * once a final post-tool answer is present.
 */
export function getAnswerPartsForRendering(
  parts: ChatMessagePart[],
  options: { isAssistant: boolean },
): ChatMessagePart[] {
  if (!options.isAssistant) return parts;

  let lastToolIndex = -1;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part && isToolEvidencePart(part)) lastToolIndex = index;
  }

  if (lastToolIndex === -1) return parts;

  const hasFinalText = parts.slice(lastToolIndex + 1).some(isNonEmptyTextPart);
  if (!hasFinalText) return parts;

  return parts.filter((part, index) => part.type !== "text" || index > lastToolIndex);
}

const SKILL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "load_skill",
  "veryfront__load_skill",
  "load_skill_reference",
  "veryfront__load_skill_reference",
  "execute_skill_script",
  "veryfront__execute_skill_script",
]);

/** Check if a tool part is a skill-related tool. */
export function isSkillToolPart(tool: ChatToolPart | ChatDynamicToolPart): boolean {
  return SKILL_TOOL_NAMES.has(tool.toolName);
}

/** Check if a part is a reasoning part */
export function isReasoningPart(part: ChatMessagePart): part is ChatReasoningPart {
  return part.type === "reasoning";
}

/**
 * Whether a reasoning part has anything to show.
 *
 * AG-UI allows a reasoning message to open and close with no content events,
 * and leaves it to the consumer to decide whether to display the result. A
 * model that did no thinking on a step still produces the pair, so rendering it
 * would put an empty "Thought for …" disclosure in the transcript. A part that
 * is still streaming has yet to say, and a redacted or signed part carries
 * meaning without visible text.
 */
function hasReasoningToShow(part: ChatReasoningPart): boolean {
  if (part.state === "streaming") return true;
  return part.text !== "" || part.signature !== undefined || part.redactedData !== undefined;
}

/**
 * Part group types for ordered rendering
 */
export type PartGroup =
  | { type: "text"; content: string }
  | { type: "file"; file: ChatFilePart }
  | { type: "tool"; tool: ChatToolPart | ChatDynamicToolPart }
  | { type: "reasoning"; text: string; isStreaming: boolean }
  | { type: "step"; stepIndex: number; isComplete: boolean };

/**
 * Group consecutive parts for ordered rendering
 * Returns an array of groups, each containing either consecutive text parts, a tool part, or a reasoning part
 */
export function groupPartsInOrder(parts: ChatMessagePart[]): PartGroup[] {
  const groups: PartGroup[] = [];
  let textBuffer = "";

  function flushText(): void {
    if (!textBuffer) return;
    groups.push({ type: "text", content: textBuffer });
    textBuffer = "";
  }

  for (const part of withToolApprovals(parts)) {
    if (part.type === "text") {
      textBuffer += part.text;
      continue;
    }

    // Skip tool-result parts without flushing text buffer
    if (part.type === "tool-result") {
      continue;
    }

    // Same: skipping without flushing keeps text either side of an empty
    // reasoning part in one block instead of splitting it in two.
    if (isReasoningPart(part) && !hasReasoningToShow(part)) {
      continue;
    }

    flushText();

    if (part.type === "file") {
      groups.push({ type: "file", file: part });
      continue;
    }

    if (isToolPart(part)) {
      groups.push({ type: "tool", tool: part });
      continue;
    }

    if (isReasoningPart(part)) {
      groups.push({
        type: "reasoning",
        text: part.text,
        isStreaming: part.state === "streaming",
      });
      continue;
    }

    if (part.type === "step-start" || part.type === "step-end") {
      groups.push({
        type: "step",
        stepIndex: (part as { stepIndex: number }).stepIndex,
        isComplete: part.type === "step-end",
      });
      continue;
    }
    // Skip other non-renderable parts
  }

  flushText();
  return groups;
}

/** Numbered markers refer only to the native sources emitted by the runtime. */
export function extractNativeSources(parts: ChatMessagePart[]): Source[] {
  const sources: Source[] = [];

  for (const part of parts) {
    if (part.type === "source-url") {
      sources.push({
        title: part.title ?? part.url,
        url: part.url,
      });
      continue;
    }

    if (part.type === "source-document") {
      sources.push({
        title: part.title,
        ...(part.page != null ? { page: part.page } : {}),
        ...(part.passage ? { snippet: part.passage } : {}),
      });
    }
  }
  return sources;
}

/** List native sources in citation order, then append each tool result’s `documents` array. */
export function extractSourcesFromParts(parts: ChatMessagePart[]): Source[] {
  const sources = extractNativeSources(parts);
  for (const part of parts) {
    if (part.type !== "tool-result") continue;

    const result = (part as { result?: unknown }).result;
    if (!result || typeof result !== "object") continue;

    const docs = (result as Record<string, unknown>).documents;
    if (!Array.isArray(docs)) continue;

    for (const doc of docs) {
      if (!doc || typeof doc !== "object") continue;
      sources.push(toolDocumentSource(doc as Record<string, unknown>));
    }
  }

  return sources;
}

function toolDocumentSource(doc: Record<string, unknown>): Source {
  const title = typeof doc.title === "string" ? doc.title : doc.name;
  const content = typeof doc.content === "string" ? doc.content.slice(0, 200) : undefined;
  return {
    title: typeof title === "string" ? title : "Source",
    url: typeof doc.url === "string" ? doc.url : undefined,
    score: typeof doc.score === "number" ? doc.score : undefined,
    snippet: typeof doc.snippet === "string" ? doc.snippet : content,
  };
}
