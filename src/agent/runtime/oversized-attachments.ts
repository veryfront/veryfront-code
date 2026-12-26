/**
 * Attachments a provider refused as too large to send inline.
 *
 * A large attachment sent as a native file or image part can make one request
 * larger than the provider's per-minute token limit. The provider then refuses
 * that request, and every later turn that replays the same attachment natively,
 * however long the user waits. Once a request is refused this way, each
 * attachment it carried that has an upload id is recorded here, and later
 * requests send it only as its `<uploaded_files>` reference, which the agent
 * reads with a tool.
 *
 * Only upload ids are recorded. An upload id names one stored file, so a record
 * can never match a different file, and the same upload attached again is the
 * same size. A URL is not: two conversations can attach the same URL, so a
 * URL-only attachment is never recorded. An inline `data:` attachment is never
 * recorded either: its reference names no location the agent could read, so
 * dropping the native part would lose the file. Both keep being sent natively
 * and fail visibly instead.
 *
 * The record is kept in this process and bounded.
 *
 * @module agent/runtime/oversized-attachments
 */

import { attachmentTokenEstimate } from "../../chat/message-part-parsing.ts";
import { parseProviderError } from "#veryfront/chat/provider-errors.ts";
import { REQUEST_TOO_LARGE_ERROR } from "#veryfront/chat/provider-error-registry.ts";
import { isRecord } from "#veryfront/chat/conversation.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import {
  privateTextIncludes,
  privateTextStartsWith,
  privateTextToLowerCase,
  privateTextTrimStart,
} from "#veryfront/security/private-text.ts";

const hasOwn = Object.hasOwn;
const isArray = Array.isArray;

/** An upload reference alone does not give the model access to the document. */
export const OMITTED_UPLOAD_NOTICE =
  "Some attachment content was omitted because of size. Read missing content with an available tool before using it. If you cannot access it, tell the user.";

/** The most attachments remembered; the oldest is forgotten first. */
const MAX_RECORDED_ATTACHMENTS = 1024;

const recordedAttachmentKeys = createPrivateSet<string>();

function readNonEmptyString(part: Record<string, unknown>, key: string): string | undefined {
  if (!hasOwn(part, key)) return undefined;
  const value = part[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * The key an attachment is recorded under: its upload id. `undefined` when it
 * has none, or when its bytes ride inline in a `data:` URL: those bytes may be
 * the only copy the model gets, so such a part is never recorded and never
 * replayed as a reference only, whatever upload id it also carries.
 */
function attachmentKey(part: unknown): string | undefined {
  if (!isRecord(part) || (part.type !== "file" && part.type !== "image")) return undefined;
  const url = readNonEmptyString(part, "url");
  if (
    url !== undefined &&
    privateTextStartsWith(privateTextToLowerCase(privateTextTrimStart(url)), "data:")
  ) {
    return undefined;
  }
  return readNonEmptyString(part, "uploadId") ?? readNonEmptyString(part, "upload_id");
}

/** The attribute escaping `buildDataFileAnnotation` applies, so a lookup matches what it wrote. */
function escapeXmlAttribute(value: string): string {
  let escaped = "";
  for (let index = 0; index < value.length; index++) {
    const character = value[index]!;
    if (character === "&") escaped += "&amp;";
    else if (character === '"') escaped += "&quot;";
    else if (character === "<") escaped += "&lt;";
    else if (character === ">") escaped += "&gt;";
    else escaped += character;
  }
  return escaped;
}

/**
 * Whether text already names an upload in an `<uploaded_files>` annotation. A
 * reference replacing a refused attachment is added beside an existing
 * annotation unless that annotation already names the same upload.
 */
export function annotationNamesUpload(text: string, uploadId: string | undefined): boolean {
  return uploadId !== undefined &&
    privateTextIncludes(text, "<uploaded_files>") &&
    privateTextIncludes(text, `upload_id="${escapeXmlAttribute(uploadId)}"`);
}

function rememberKey(key: string): void {
  // Re-adding moves a key to the newest end, so a file refused again is kept.
  recordedAttachmentKeys.delete(key);
  recordedAttachmentKeys.add(key);
  while (recordedAttachmentKeys.size > MAX_RECORDED_ATTACHMENTS) {
    const oldest = recordedAttachmentKeys.values().next();
    if (oldest.done === true) break;
    recordedAttachmentKeys.delete(oldest.value);
  }
}

/**
 * Only uploaded files have a retrievable reference. The API publishes half the
 * model context per file. Recompute that limit for the served model without
 * recording a refusal that would follow the upload to a larger model.
 */
export function isOversizedAttachment(part: unknown, context?: number): boolean {
  const key = attachmentKey(part);
  if (key === undefined) return false;
  if (recordedAttachmentKeys.has(key)) return true;
  if (context === undefined) return false;
  const { estimatedTokens } = attachmentTokenEstimate(part);
  return estimatedTokens !== undefined && estimatedTokens > Math.floor(context / 2);
}

/**
 * Record every uploaded attachment the user sent natively in a request the
 * provider refused as too large. Which one tipped the request over cannot be
 * told, so each is replayed as a reference from then on. Returns how many were
 * recorded.
 */
export function recordOversizedAttachments(
  messages: ReadonlyArray<{ readonly role: string; readonly parts?: unknown }>,
): number {
  let recorded = 0;
  for (let index = 0; index < messages.length; index++) {
    if (!hasOwn(messages, index)) continue;
    const message = messages[index]!;
    if (message.role !== "user" || !isArray(message.parts)) continue;
    const parts: readonly unknown[] = message.parts;
    for (let partIndex = 0; partIndex < parts.length; partIndex++) {
      if (!hasOwn(parts, partIndex)) continue;
      const key = attachmentKey(parts[partIndex]);
      if (key === undefined) continue;
      rememberKey(key);
      recorded++;
    }
  }
  return recorded;
}

/**
 * Record the request's attachments when a model call failed because the
 * provider refused the request as too large. Any other failure, a rate limit
 * included, records nothing.
 */
export function recordOversizedAttachmentsOnRefusal(
  error: unknown,
  messages: ReadonlyArray<{ readonly role: string; readonly parts?: unknown }>,
): boolean {
  if (parseProviderError(error).code !== REQUEST_TOO_LARGE_ERROR.code) return false;
  return recordOversizedAttachments(messages) > 0;
}

/** Forget every recorded attachment. Tests only. */
export function resetOversizedAttachmentsForTesting(): void {
  recordedAttachmentKeys.clear();
}
