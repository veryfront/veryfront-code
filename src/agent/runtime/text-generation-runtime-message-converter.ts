import { findActiveSkillCall } from "#veryfront/skill/active-skill.ts";
import { readToolResultOwnDataProperty } from "#veryfront/tool/result.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import {
  privateTextEndsWith,
  privateTextIncludes,
  privateTextStartsWith,
  privateTextTrimStart,
} from "#veryfront/security/private-text.ts";
import {
  appendPrivateArray,
  findLastPrivateArrayIndex,
  flatMapPrivateArray,
  mapPrivateArray,
  pushPrivateArray,
  somePrivateArray,
} from "#veryfront/security/private-array.ts";
/**
 * Text-Generation Runtime Message Converter
 *
 * Converts between veryfront's internal Message format and the current
 * text-generation runtime message format.
 *
 * @module ai/agent/runtime/text-generation-runtime-message-converter
 */

import type {
  TextGenerationRuntimeAssistantMessage,
  TextGenerationRuntimeFilePart,
  TextGenerationRuntimeMessage,
  TextGenerationRuntimeTextPart,
  TextGenerationRuntimeToolCallPart,
  TextGenerationRuntimeToolMessage,
  TextGenerationRuntimeToolResultPart,
} from "./text-generation-runtime-message-types.ts";
import { assertProviderReachableAttachment } from "./attachment-reachability.ts";
import { createProviderToolResultOutput, isProviderChildToolResult } from "./message-adapter.ts";
import { buildDataFileAnnotation } from "#veryfront/chat/types.ts";
import { getTextFromParts, getToolArguments, type Message, type ToolCallPart } from "../types.ts";
import { annotationNamesUpload, isOversizedAttachment } from "./oversized-attachments.ts";
import {
  isProviderReplayDelivered,
  markProviderReplayDelivered,
  readAttachedProviderMetadata,
} from "./provider-metadata.ts";
import {
  collectAnthropicProviderToolCallIds,
  groupAnthropicRawAssistantMessagesByAnchor,
} from "./anthropic-provider-replay-block.ts";

const hasOwn = Object.hasOwn;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const isArray = Array.isArray;

function getStringPartField(part: unknown, key: string): string | undefined {
  if (!part || typeof part !== "object" || isArray(part)) return undefined;

  const value = (part as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !isArray(value);
}

function getRecordPartField(part: unknown, key: string): Record<string, unknown> | undefined {
  if (!isRecord(part)) return undefined;

  const value = part[key];
  return isRecord(value) ? value : undefined;
}

function hasOwnField(part: Record<string, unknown>, key: string): boolean {
  return hasOwn(part, key);
}

function isProviderExecutedToolPart(part: Record<string, unknown>): boolean {
  const descriptor = getOwnPropertyDescriptor(part, "providerExecuted");
  return descriptor !== undefined && hasOwn(descriptor, "value") && descriptor.value === true;
}

function getToolCallId(part: unknown): string | undefined {
  return getStringPartField(part, "toolCallId") ??
    getStringPartField(part, "tool_call_id") ??
    getStringPartField(part, "id");
}

function getProviderExecutedToolCallId(part: unknown): string | undefined {
  if (!isRecord(part) || !isProviderExecutedToolPart(part)) {
    return undefined;
  }

  return getToolCallId(part);
}

function shouldSkipProviderExecutedToolResult(
  part: unknown,
  providerExecutedToolCallIds: Set<string>,
): boolean {
  if (!isRecord(part)) {
    return false;
  }

  if (part.type !== "tool-result" && part.type !== "tool_result") {
    return false;
  }

  if (isProviderExecutedToolPart(part)) {
    return true;
  }

  const toolCallId = getToolCallId(part);
  if (!toolCallId || !providerExecutedToolCallIds.has(toolCallId)) {
    return false;
  }

  providerExecutedToolCallIds.delete(toolCallId);
  return true;
}

function consumeProviderExecutedToolResults(
  message: Message,
  providerExecutedToolCallIds: Set<string>,
): void {
  for (let partIndex = 0; partIndex < message.parts.length; partIndex++) {
    if (!hasOwn(message.parts, partIndex)) continue;
    const part = message.parts[partIndex]!;
    shouldSkipProviderExecutedToolResult(part, providerExecutedToolCallIds);
  }
}

function getToolInputRecord(part: Record<string, unknown>): Record<string, unknown> {
  return getRecordPartField(part, "args") ?? getRecordPartField(part, "input") ?? {};
}

function getTextGenerationToolCallPart(
  part: unknown,
  providerExecutedToolCallIds: ReadonlySet<string> = createPrivateSet(),
): TextGenerationRuntimeToolCallPart | null {
  if (!isRecord(part) || typeof part.type !== "string") {
    return null;
  }

  if (
    part.type !== "tool_call" &&
    part.type !== "tool-call" &&
    !(privateTextStartsWith(part.type, "tool-") && part.type !== "tool-result")
  ) {
    return null;
  }
  const toolCallId = getToolCallId(part);
  const toolName = getStringPartField(part, "toolName") ??
    getStringPartField(part, "tool_name") ??
    getStringPartField(part, "name") ??
    (privateTextStartsWith(part.type, "tool-") && part.type !== "tool-call"
      ? part.type.replace(/^tool-/, "")
      : undefined);

  if (!toolCallId || !toolName) {
    return null;
  }
  if (isProviderExecutedToolPart(part) || providerExecutedToolCallIds.has(toolCallId)) {
    return null;
  }

  return {
    type: "tool-call",
    toolCallId,
    toolName,
    input: getToolInputRecord(part),
  };
}

function addProviderMetadataToolCallIds(
  message: Message,
  providerExecutedToolCallIds: Set<string>,
): void {
  const metadata = readAttachedProviderMetadata(message);
  if (!isRecord(metadata) || !isRecord(metadata.anthropic)) return;
  for (
    const id of collectAnthropicProviderToolCallIds(metadata.anthropic.rawAssistantMessages)
  ) {
    providerExecutedToolCallIds.add(id);
  }
}

function getTextGenerationToolResultPart(
  part: unknown,
  toolNamesById: ReadonlyMap<string, string>,
): TextGenerationRuntimeToolResultPart | null {
  if (!isRecord(part) || part.type !== "tool-result" && part.type !== "tool_result") {
    return null;
  }

  const toolCallId = getToolCallId(part);
  if (!toolCallId) {
    return null;
  }

  let value: unknown;
  if (hasOwnField(part, "result")) value = part.result;
  else if (hasOwnField(part, "output")) value = part.output;
  else value = null;

  const toolName = getStringPartField(part, "toolName") ??
    getStringPartField(part, "tool_name") ??
    toolNamesById.get(toolCallId) ??
    "unknown";

  return {
    type: "tool-result",
    toolCallId,
    toolName,
    output: isProviderChildToolResult({ toolCallId, toolName, output: value }, part)
      ? createProviderToolResultOutput({ toolCallId, toolName, output: value }, part)
      : { type: "json", value },
  };
}

/** @internal Provider-visible text annotation shared with input validation. */
export function buildAttachmentContextFromParts(parts: Message["parts"]): string {
  if (privateTextIncludes(getTextFromParts(parts), "<uploaded_files>")) return "";
  const refs = flatMapPrivateArray(parts, (part) => {
    const type = getStringPartField(part, "type");
    if (type !== "file" && type !== "image") return [];

    const mediaType = getStringPartField(part, "mediaType");
    if (!mediaType) return [];

    const uploadId = getStringPartField(part, "uploadId") ?? getStringPartField(part, "upload_id");
    const uploadPath = getStringPartField(part, "uploadPath") ??
      getStringPartField(part, "upload_path");
    const url = getStringPartField(part, "url");

    return [{
      __proto__: null,
      name: getStringPartField(part, "filename") ?? (type === "image" ? "image" : "file"),
      mediaType,
      ...(uploadId ? { uploadId } : {}),
      ...(uploadPath ? { path: uploadPath } : {}),
      // Never inline a `data:` URL here — it would dump the whole base64 blob
      // into the prompt as text. The bytes ride in the native file part below.
      ...(url && !privateTextStartsWith(url, "data:") ? { url } : {}),
    }];
  });

  return refs.length > 0 ? buildDataFileAnnotation(refs) : "";
}

function appendReadableAttachmentContext(text: string, attachmentContext: string): string {
  const normalizedContext = privateTextTrimStart(attachmentContext);
  if (!normalizedContext) {
    return text;
  }

  if (text.length === 0) {
    return normalizedContext;
  }

  let separator: string;
  if (privateTextEndsWith(text, "\n\n")) separator = "";
  else if (privateTextEndsWith(text, "\n")) separator = "\n";
  else separator = "\n\n";
  return `${text}${separator}${normalizedContext}`;
}

/** @internal Exact text projection shared with input validation. */
export function getUserTextWithAttachmentContext(parts: Message["parts"]): string {
  const text = getTextFromParts(parts);
  return privateTextIncludes(text, "<uploaded_files>")
    ? text
    : appendReadableAttachmentContext(text, buildAttachmentContextFromParts(parts));
}

/** @internal Text metadata sent in native attachment parts, independent of annotations. */
export function getProviderAttachmentMetadata(parts: Message["parts"]): string[] {
  return flatMapPrivateArray(getUserFileParts(parts, false), (part) => {
    const metadata = [part.mediaType];
    if (part.filename) pushPrivateArray(metadata, part.filename);
    if (!privateTextStartsWith(part.url, "data:")) pushPrivateArray(metadata, part.url);
    return metadata;
  });
}

function getUserFileParts(
  parts: Message["parts"],
  requireInternetReachableAttachments: boolean,
): TextGenerationRuntimeFilePart[] {
  return flatMapPrivateArray(parts, (part) => {
    const type = getStringPartField(part, "type");
    if (type !== "file" && type !== "image") return [];
    // Refused as too large on an earlier request: only its `<uploaded_files>`
    // reference, which the attachment context below still carries, is sent.
    if (isOversizedAttachment(part)) return [];

    const mediaType = getStringPartField(part, "mediaType");
    const url = getStringPartField(part, "url");
    // `data:` URLs (inline base64) are kept so the model receives the bytes as a
    // native image/file part (guest / no-project attachments have no fetchable URL).
    if (!mediaType || !url) return [];

    // A remote provider dereferences this URL from its own network. A URL that
    // can never resolve there comes back as a bare 400 that names nothing, so
    // it fails here instead, naming the attachment. A server-local runtime
    // fetches from this machine, where those URLs do resolve, so it is exempt.
    if (requireInternetReachableAttachments) {
      assertProviderReachableAttachment({
        url,
        filename: getStringPartField(part, "filename"),
        mediaType,
      });
    }

    return [{
      type,
      mediaType,
      url,
      ...(getStringPartField(part, "filename")
        ? { filename: getStringPartField(part, "filename") }
        : {}),
    }];
  });
}

/**
 * How a converted prompt will reach the model.
 *
 * `requireInternetReachableAttachments` says whether the runtime that receives
 * this prompt fetches attachment URLs from its own network — every remote
 * provider does, and a `server-local` runtime does not. Defaulting to `true`
 * keeps the check on for the common case; callers holding the runtime turn it
 * off (`src/agent/runtime/index.ts`).
 */
export interface TextGenerationRuntimeConversionOptions {
  requireInternetReachableAttachments?: boolean;
}

/**
 * References for attachments refused as too large that the message's own
 * `<uploaded_files>` annotation does not name. A message without an
 * annotation gets every reference from `buildAttachmentContextFromParts`, so
 * this is empty for it.
 */
export function buildRefusedAttachmentContext(
  parts: Message["parts"],
  text: string,
  context?: number,
): string {
  if (!privateTextIncludes(text, "<uploaded_files>")) return "";
  const refs = flatMapPrivateArray(parts, (part) => {
    const type = getStringPartField(part, "type");
    if ((type !== "file" && type !== "image") || !isOversizedAttachment(part, context)) return [];
    const mediaType = getStringPartField(part, "mediaType");
    const uploadId = getStringPartField(part, "uploadId") ?? getStringPartField(part, "upload_id");
    if (!mediaType || annotationNamesUpload(text, uploadId)) return [];
    const uploadPath = getStringPartField(part, "uploadPath") ??
      getStringPartField(part, "upload_path");
    const url = getStringPartField(part, "url");
    return [{
      __proto__: null,
      name: getStringPartField(part, "filename") ?? (type === "image" ? "image" : "file"),
      mediaType,
      ...(uploadId ? { uploadId } : {}),
      ...(uploadPath ? { path: uploadPath } : {}),
      ...(url && !privateTextStartsWith(url, "data:") ? { url } : {}),
    }];
  });
  return refs.length > 0 ? buildDataFileAnnotation(refs) : "";
}

function convertUserRuntimeMessage(
  msg: Message,
  requireInternetReachableAttachments: boolean,
): TextGenerationRuntimeMessage {
  const fileParts = getUserFileParts(msg.parts, requireInternetReachableAttachments);
  if (fileParts.length === 0) {
    const text = getUserTextWithAttachmentContext(msg.parts);
    return {
      role: "user",
      content: text + buildRefusedAttachmentContext(msg.parts, getTextFromParts(msg.parts)),
    };
  }

  const text = getTextFromParts(msg.parts);
  const attachmentContext = privateTextIncludes(text, "<uploaded_files>")
    ? buildRefusedAttachmentContext(msg.parts, text)
    : buildAttachmentContextFromParts(msg.parts);
  const content: Array<TextGenerationRuntimeTextPart | TextGenerationRuntimeFilePart> = [];
  if (text.length > 0) pushPrivateArray(content, { type: "text", text });
  appendPrivateArray(content, fileParts);
  if (attachmentContext.length > 0) {
    pushPrivateArray(content, { type: "text", text: privateTextTrimStart(attachmentContext) });
  }
  return { role: "user", content };
}

function convertAssistantRuntimeMessage(
  msg: Message,
  providerExecutedToolCallIds: Set<string>,
): TextGenerationRuntimeMessage {
  const content: Array<TextGenerationRuntimeTextPart | TextGenerationRuntimeToolCallPart> = [];

  for (let partIndex = 0; partIndex < msg.parts.length; partIndex++) {
    if (!hasOwn(msg.parts, partIndex)) continue;
    const part = msg.parts[partIndex]!;
    if (part.type === "text" && "text" in part) {
      pushPrivateArray(content, { type: "text", text: (part as { text: string }).text });
      continue;
    }

    const toolPart = getTextGenerationToolCallPart(part, providerExecutedToolCallIds);
    if (toolPart) {
      pushPrivateArray(content, {
        type: "tool-call",
        toolCallId: toolPart.toolCallId,
        toolName: toolPart.toolName,
        input: part.type === "tool_call" ? toolPart.input : getToolArguments(part as ToolCallPart),
      });
    }
  }

  // Ensure non-empty content (providers need at least empty text for tool-only messages)
  if (content.length === 0) {
    pushPrivateArray(content, { type: "text", text: "" });
  }

  const providerMetadata = readAttachedProviderMetadata(msg);
  const assistantMessage: TextGenerationRuntimeAssistantMessage = {
    role: "assistant",
    content,
    ...(providerMetadata === undefined ? {} : { providerMetadata }),
  };
  return assistantMessage;
}

function convertToolRuntimeMessage(
  msg: Message,
  providerExecutedToolCallIds: Set<string>,
): TextGenerationRuntimeMessage {
  const content: TextGenerationRuntimeToolMessage["content"] = [];
  const toolNamesById = createPrivateMap<string, string>();

  for (let partIndex = 0; partIndex < msg.parts.length; partIndex++) {
    if (!hasOwn(msg.parts, partIndex)) continue;
    const part = msg.parts[partIndex]!;
    if (
      shouldSkipProviderExecutedToolResult(part, providerExecutedToolCallIds)
    ) {
      continue;
    }

    const toolResultPart = getTextGenerationToolResultPart(part, toolNamesById);
    if (toolResultPart) {
      pushPrivateArray(content, toolResultPart);
    }
  }

  const toolMessage: TextGenerationRuntimeToolMessage = { role: "tool", content };
  return toolMessage;
}

/**
 * Convert a veryfront Message to the current text-generation runtime message format.
 */
export function convertToTextGenerationRuntimeMessage(
  msg: Message,
  options:
    & { providerExecutedToolCallIds?: Set<string> }
    & TextGenerationRuntimeConversionOptions = {},
): TextGenerationRuntimeMessage {
  const providerExecutedToolCallIds = options.providerExecutedToolCallIds ??
    createPrivateSet<string>();
  addProviderMetadataToolCallIds(msg, providerExecutedToolCallIds);
  const requireInternetReachableAttachments = options.requireInternetReachableAttachments ?? true;

  switch (msg.role) {
    case "system": {
      const text = getTextFromParts(msg.parts);
      return { role: "system", content: text };
    }

    case "user":
      return convertUserRuntimeMessage(msg, requireInternetReachableAttachments);

    case "assistant":
      return convertAssistantRuntimeMessage(msg, providerExecutedToolCallIds);

    case "tool":
      return convertToolRuntimeMessage(msg, providerExecutedToolCallIds);

    default: {
      // Fallback: treat as user message
      const text = getTextFromParts(msg.parts);
      return { role: "user", content: text };
    }
  }
}

function textPartHasContent(part: Message["parts"][number]): boolean {
  return typeof (part as { text?: unknown }).text === "string" &&
    (part as { text: string }).text.length > 0;
}

function collectMessageProviderToolCallIds(
  message: Message,
  providerExecutedToolCallIds: Set<string>,
): void {
  for (let partIndex = 0; partIndex < message.parts.length; partIndex++) {
    if (!hasOwn(message.parts, partIndex)) continue;
    const part = message.parts[partIndex]!;
    const toolCallId = getProviderExecutedToolCallId(part);
    if (toolCallId) providerExecutedToolCallIds.add(toolCallId);
  }
}

/**
 * Whether `convertToTextGenerationRuntimeMessages` forwards this message to the
 * provider rather than dropping it.
 *
 * Only assistant messages are ever dropped, and only when they carry no text,
 * no tool call, and no attached provider metadata. Exported so input validation
 * can mirror the drop: a dropped message leaves the messages on either side of
 * it adjacent, and the provider then merges those into one turn.
 */
export function hasProviderSendableAssistantContent(
  message: Message,
  priorProviderExecutedToolCallIds: ReadonlySet<string> = createPrivateSet(),
): boolean {
  if (message.role !== "assistant") return true;
  if (readAttachedProviderMetadata(message) !== undefined) return true;

  // Conversion registers every provider-executed call before it inspects any
  // ordinary call in the same assistant message. Mirror that state here so a
  // duplicate ID cannot make the predicate claim content that conversion will
  // remove.
  const providerExecutedToolCallIds = createPrivateSet(priorProviderExecutedToolCallIds);
  collectMessageProviderToolCallIds(message, providerExecutedToolCallIds);

  for (let partIndex = 0; partIndex < message.parts.length; partIndex++) {
    if (!hasOwn(message.parts, partIndex)) continue;
    const part = message.parts[partIndex]!;
    if (part.type === "text" && "text" in part) {
      if (textPartHasContent(part)) return true;
      continue;
    }

    if (shouldSkipProviderExecutedToolResult(part, providerExecutedToolCallIds)) continue;
    if (getTextGenerationToolCallPart(part, providerExecutedToolCallIds) !== null) return true;
  }
  return false;
}

function collectSendableAssistantMessage(
  message: Message,
  providerExecutedToolCallIds: Set<string>,
  sendable: Set<Message>,
): void {
  if (hasProviderSendableAssistantContent(message, providerExecutedToolCallIds)) {
    sendable.add(message);
    convertAssistantMessageToTextGenerationRuntimeMessages(
      message,
      providerExecutedToolCallIds,
    );
  } else {
    consumeProviderExecutedToolResults(message, providerExecutedToolCallIds);
  }
}

/** Assistant messages retained after applying conversation-level provider call identity. */
export function getProviderSendableAssistantMessages(
  messages: readonly Message[],
): ReadonlySet<Message> {
  const sendable = createPrivateSet<Message>();
  const providerExecutedToolCallIds = createPrivateSet<string>();
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex]!;
    if (message.role === "user" || message.role === "system") {
      providerExecutedToolCallIds.clear();
    }
    addProviderMetadataToolCallIds(message, providerExecutedToolCallIds);
    collectMessageProviderToolCallIds(message, providerExecutedToolCallIds);
    if (message.role === "assistant") {
      collectSendableAssistantMessage(message, providerExecutedToolCallIds, sendable);
      continue;
    }
    if (message.role === "tool") {
      consumeProviderExecutedToolResults(message, providerExecutedToolCallIds);
    }
  }
  return sendable;
}

/** Tool messages retained after applying conversation-level provider call identity. */
export function getProviderSendableToolMessages(
  messages: readonly Message[],
): ReadonlySet<Message> {
  const sendable = createPrivateSet<Message>();
  const providerExecutedToolCallIds = createPrivateSet<string>();
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex]!;
    if (message.role === "user" || message.role === "system") {
      providerExecutedToolCallIds.clear();
    }
    addProviderMetadataToolCallIds(message, providerExecutedToolCallIds);
    collectMessageProviderToolCallIds(message, providerExecutedToolCallIds);
    if (message.role !== "tool") continue;
    const converted = convertToTextGenerationRuntimeMessage(message, {
      providerExecutedToolCallIds,
    });
    if (converted.role === "tool" && converted.content.length > 0) sendable.add(message);
  }
  return sendable;
}

function isCompactedHistoricalAssistant(
  message: Message,
  index: number,
  lastHistoricalAssistantTextIndex: number,
  providerExecutedToolCallIds: ReadonlySet<string>,
): boolean {
  return message.role === "assistant" &&
    index < lastHistoricalAssistantTextIndex &&
    somePrivateArray(
      message.parts,
      (part) => getTextGenerationToolCallPart(part, providerExecutedToolCallIds) !== null,
    ) &&
    !somePrivateArray(message.parts, (part) =>
      part.type === "text" && "text" in part &&
      typeof (part as { text?: unknown }).text === "string" &&
      (part as { text: string }).text.length > 0);
}

function readRuntimeToolResult(
  part: Message["parts"][number],
): { toolName: string; value: unknown } | undefined {
  const toolName = readToolResultOwnDataProperty(part, "toolName");
  return readToolResultOwnDataProperty(part, "type") === "tool-result" &&
      typeof toolName === "string"
    ? { toolName, value: readToolResultOwnDataProperty(part, "result") }
    : undefined;
}

/**
 * Assistant messages Anthropic removes when compacting completed historical
 * client-tool rounds. The request builder drops their tool calls once a later
 * historical assistant text answer exists, so a tool-call-only message no
 * longer separates the user turns on either side. The builder keeps the active
 * skill call and result. Set `keepActiveSkill` to leave that message out.
 */
export function getAnthropicCompactedAssistantMessages(
  messages: readonly Message[],
  options: { keepActiveSkill?: boolean } = {},
): ReadonlySet<Message> {
  const compacted = createPrivateSet<Message>();
  const activeSkillIndex = options.keepActiveSkill
    ? findActiveSkillCall(messages, readRuntimeToolResult)?.index
    : undefined;
  const lastUserIndex = findLastPrivateArrayIndex(messages, (message) => message.role === "user");
  const lastHistoricalAssistantTextIndex = findLastPrivateArrayIndex(
    messages,
    (message, index) =>
      index < lastUserIndex &&
      message.role === "assistant" &&
      somePrivateArray(message.parts, (part) =>
        part.type === "text" && "text" in part &&
        typeof (part as { text?: unknown }).text === "string" &&
        (part as { text: string }).text.length > 0),
  );
  const providerExecutedToolCallIds = createPrivateSet<string>();

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === "user" || message.role === "system") {
      providerExecutedToolCallIds.clear();
    }
    addProviderMetadataToolCallIds(message, providerExecutedToolCallIds);
    collectMessageProviderToolCallIds(message, providerExecutedToolCallIds);
    if (
      index !== activeSkillIndex &&
      isCompactedHistoricalAssistant(
        message,
        index,
        lastHistoricalAssistantTextIndex,
        providerExecutedToolCallIds,
      )
    ) {
      compacted.add(message);
    }
    if (message.role === "tool") {
      consumeProviderExecutedToolResults(message, providerExecutedToolCallIds);
    }
  }

  return compacted;
}

function splitAnthropicProviderMetadata(
  providerMetadata: Record<string, unknown>,
  segmentCount: number,
): Record<string, unknown>[] | undefined {
  if (!isRecord(providerMetadata.anthropic)) return undefined;
  const anthropic = providerMetadata.anthropic;
  const grouped = groupAnthropicRawAssistantMessagesByAnchor(
    anthropic.rawAssistantMessages,
    segmentCount,
  );
  return grouped && mapPrivateArray(grouped, (rawAssistantMessages) => ({
    ...providerMetadata,
    anthropic: { ...anthropic, rawAssistantMessages },
  }));
}

function attachSplitAssistantMetadata(
  message: Message,
  providerMetadata: Record<string, unknown>,
  assistantMessages: Extract<TextGenerationRuntimeMessage, { role: "assistant" }>[],
): void {
  const splitMetadata = splitAnthropicProviderMetadata(
    providerMetadata,
    assistantMessages.length,
  );
  if (splitMetadata === undefined) {
    throw new TypeError("Provider replay metadata cannot follow a split assistant turn");
  }
  for (let index = 0; index < assistantMessages.length; index++) {
    const assistantMessage = assistantMessages[index]!;
    assistantMessage.providerMetadata = splitMetadata[index];
    if (isProviderReplayDelivered(message)) {
      markProviderReplayDelivered(assistantMessage);
    }
  }
}

function attachConvertedAssistantMetadata(
  message: Message,
  messages: TextGenerationRuntimeMessage[],
): void {
  const providerMetadata = readAttachedProviderMetadata(message);
  const assistantMessages: Extract<TextGenerationRuntimeMessage, { role: "assistant" }>[] = [];
  for (let index = 0; index < messages.length; index++) {
    const entry = messages[index];
    if (entry?.role === "assistant") pushPrivateArray(assistantMessages, entry);
  }
  if (providerMetadata !== undefined && assistantMessages.length === 1) {
    assistantMessages[0]!.providerMetadata = providerMetadata;
    if (isProviderReplayDelivered(message)) {
      markProviderReplayDelivered(assistantMessages[0]!);
    }
  } else if (providerMetadata !== undefined && messages.length === 0) {
    const anchorMessage: TextGenerationRuntimeMessage = {
      role: "assistant",
      content: [{ type: "text", text: "" }],
      providerMetadata,
    };
    if (isProviderReplayDelivered(message)) {
      markProviderReplayDelivered(anchorMessage);
    }
    pushPrivateArray(messages, anchorMessage);
  } else if (providerMetadata !== undefined) {
    attachSplitAssistantMetadata(message, providerMetadata, assistantMessages);
  }
}

function convertAssistantMessageToTextGenerationRuntimeMessages(
  message: Message,
  providerExecutedToolCallIds: Set<string>,
): TextGenerationRuntimeMessage[] {
  const assistantContent: TextGenerationRuntimeAssistantMessage["content"] = [];
  const deferredAssistantContent: TextGenerationRuntimeAssistantMessage["content"] = [];
  const toolResults: TextGenerationRuntimeToolMessage["content"] = [];
  const pendingToolCallIds = createPrivateSet<string>();
  const toolNamesById = createPrivateMap<string, string>();
  const messages: TextGenerationRuntimeMessage[] = [];

  const flushAssistantMessage = (content: TextGenerationRuntimeAssistantMessage["content"]) => {
    if (content.length === 0) {
      return;
    }

    pushPrivateArray(messages, {
      role: "assistant",
      content: mapPrivateArray(content, (part) => part),
    });
    content.length = 0;
  };

  const flushToolMessage = () => {
    if (toolResults.length === 0) {
      return;
    }

    pushPrivateArray(messages, {
      role: "tool",
      content: mapPrivateArray(toolResults, (part) => part),
    });
    toolResults.length = 0;
  };

  const pushAssistantPart = (
    part: TextGenerationRuntimeTextPart | TextGenerationRuntimeToolCallPart,
  ) => {
    if (part.type === "tool-call") {
      providerExecutedToolCallIds.delete(part.toolCallId);

      if (deferredAssistantContent.length > 0) {
        flushAssistantMessage(assistantContent);
        flushToolMessage();
        flushAssistantMessage(deferredAssistantContent);
      }

      pushPrivateArray(assistantContent, part);
      pendingToolCallIds.add(part.toolCallId);
      toolNamesById.set(part.toolCallId, part.toolName);
      return;
    }

    if (pendingToolCallIds.size > 0) {
      pushPrivateArray(deferredAssistantContent, part);
      return;
    }

    if (toolResults.length > 0) {
      flushAssistantMessage(assistantContent);
      flushToolMessage();
      flushAssistantMessage(deferredAssistantContent);
    }

    pushPrivateArray(assistantContent, part);
  };

  const pushToolResult = (part: TextGenerationRuntimeToolResultPart) => {
    if (!pendingToolCallIds.has(part.toolCallId)) {
      return;
    }

    pushPrivateArray(toolResults, part);
    pendingToolCallIds.delete(part.toolCallId);
  };

  for (let partIndex = 0; partIndex < message.parts.length; partIndex++) {
    if (!hasOwn(message.parts, partIndex)) continue;
    const part = message.parts[partIndex]!;
    const providerExecutedToolCallId = getProviderExecutedToolCallId(part);
    if (providerExecutedToolCallId) {
      providerExecutedToolCallIds.add(providerExecutedToolCallId);
    }

    if (part.type === "text" && "text" in part) {
      pushAssistantPart({ type: "text", text: (part as { text: string }).text });
      continue;
    }

    const toolCallPart = getTextGenerationToolCallPart(part, providerExecutedToolCallIds);
    if (toolCallPart) {
      pushAssistantPart(toolCallPart);
      continue;
    }

    if (shouldSkipProviderExecutedToolResult(part, providerExecutedToolCallIds)) {
      continue;
    }

    const toolResultPart = getTextGenerationToolResultPart(part, toolNamesById);
    if (toolResultPart) {
      pushToolResult(toolResultPart);
    }
  }

  flushAssistantMessage(assistantContent);
  flushToolMessage();
  flushAssistantMessage(deferredAssistantContent);

  attachConvertedAssistantMetadata(message, messages);

  return messages;
}

function appendConvertedRuntimeMessages(
  textGenerationRuntimeMessages: TextGenerationRuntimeMessage[],
  convertedMessages: TextGenerationRuntimeMessage[],
): void {
  for (let convertedIndex = 0; convertedIndex < convertedMessages.length; convertedIndex++) {
    if (!hasOwn(convertedMessages, convertedIndex)) continue;
    const convertedMessage = convertedMessages[convertedIndex]!;
    if (convertedMessage.role === "tool" && convertedMessage.content.length === 0) {
      continue;
    }

    const previousIndex = textGenerationRuntimeMessages.length - 1;
    const previousMessage = hasOwn(textGenerationRuntimeMessages, previousIndex)
      ? textGenerationRuntimeMessages[previousIndex]
      : undefined;

    if (previousMessage?.role === "tool" && convertedMessage.role === "tool") {
      appendPrivateArray(previousMessage.content, convertedMessage.content);
      continue;
    }

    pushPrivateArray(textGenerationRuntimeMessages, convertedMessage);
  }
}

/**
 * Convert an array of veryfront Messages to the current text-generation runtime message format.
 */
export function convertToTextGenerationRuntimeMessages(
  messages: Message[],
  options: TextGenerationRuntimeConversionOptions = {},
): TextGenerationRuntimeMessage[] {
  const textGenerationRuntimeMessages: TextGenerationRuntimeMessage[] = [];
  const providerExecutedToolCallIds = createPrivateSet<string>();

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex]!;
    if (message.role === "user" || message.role === "system") {
      providerExecutedToolCallIds.clear();
    }
    addProviderMetadataToolCallIds(message, providerExecutedToolCallIds);

    collectMessageProviderToolCallIds(message, providerExecutedToolCallIds);

    if (!hasProviderSendableAssistantContent(message, providerExecutedToolCallIds)) {
      consumeProviderExecutedToolResults(message, providerExecutedToolCallIds);
      continue;
    }

    const convertedMessages = message.role === "assistant"
      ? convertAssistantMessageToTextGenerationRuntimeMessages(message, providerExecutedToolCallIds)
      : [convertToTextGenerationRuntimeMessage(message, {
        providerExecutedToolCallIds,
        ...options,
      })];

    appendConvertedRuntimeMessages(textGenerationRuntimeMessages, convertedMessages);
  }

  return textGenerationRuntimeMessages;
}

/**
 * Convert messages for a provider request.
 *
 * Some providers reject assistant-prefill transcripts and require the prompt to
 * end at user/tool input. Persisted runtime history may temporarily end with an
 * assistant-only continuation message between streamed tool steps, so trim that
 * replay-only tail at the provider boundary without changing stored history.
 */
export function convertToTextGenerationRuntimeRequestMessages(
  messages: Message[],
  options: TextGenerationRuntimeConversionOptions = {},
): TextGenerationRuntimeMessage[] {
  const requestMessages = convertToTextGenerationRuntimeMessages(messages, options);

  // Only a delivered replay checkpoint may keep a trailing assistant message:
  // live in-run metadata also reaches converted messages, and providers reject
  // or misread an unexpected trailing prefill on ordinary resumes.
  while (requestMessages.length > 0) {
    const lastIndex = requestMessages.length - 1;
    const tail = hasOwn(requestMessages, lastIndex) ? requestMessages[lastIndex] : undefined;
    if (tail?.role !== "assistant" || isProviderReplayDelivered(tail)) break;
    requestMessages.length = lastIndex;
  }

  return requestMessages;
}
