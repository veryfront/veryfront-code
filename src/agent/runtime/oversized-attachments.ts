/**
 * Attachments a provider refused as too large to send inline.
 *
 * A large attachment sent as a native file or image part can make one request
 * larger than the provider's per-minute token limit. The provider then refuses
 * that request, and every later turn that replays the same attachment natively,
 * however long the user waits. Once a request is refused this way, each
 * attachment it carried that the agent can still read another way (an upload
 * id, or a URL that is not inline data) is recorded here, and the message
 * adapter replays it on later turns only as its `<uploaded_files>` reference.
 *
 * An inline `data:` attachment is never recorded: its reference names no
 * location the agent could read, so dropping the native part would lose the
 * file. It keeps being sent natively and fails visibly instead.
 *
 * The record is kept in this process and bounded. Upload ids are unique and
 * URLs name their host, so one conversation's record cannot match another
 * tenant's file.
 *
 * @module agent/runtime/oversized-attachments
 */

import { parseProviderError } from "#veryfront/chat/provider-errors.ts";
import { REQUEST_TOO_LARGE_ERROR } from "#veryfront/chat/provider-error-registry.ts";
import { isRecord } from "#veryfront/chat/conversation.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { privateTextStartsWith } from "#veryfront/security/private-text.ts";

const hasOwn = Object.hasOwn;
const isArray = Array.isArray;

/** The most attachments remembered; the oldest is forgotten first. */
const MAX_RECORDED_ATTACHMENTS = 1024;

const recordedAttachmentKeys = createPrivateSet<string>();

function readNonEmptyString(part: Record<string, unknown>, key: string): string | undefined {
  if (!hasOwn(part, key)) return undefined;
  const value = part[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * The key an attachment is recorded under: its upload id, else its URL when
 * that URL is not inline data. `undefined` when it has neither, so it is never
 * recorded and never replayed as a reference only.
 */
function attachmentKey(part: unknown): string | undefined {
  if (!isRecord(part) || (part.type !== "file" && part.type !== "image")) return undefined;
  const uploadId = readNonEmptyString(part, "uploadId") ?? readNonEmptyString(part, "upload_id");
  if (uploadId !== undefined) return `upload:${uploadId}`;
  const url = readNonEmptyString(part, "url");
  if (url !== undefined && !privateTextStartsWith(url, "data:")) return `url:${url}`;
  return undefined;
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
 * Whether an attachment part was refused as too large before and has a
 * reference the agent can read, so it must be replayed only as that reference.
 */
export function isOversizedAttachment(part: unknown): boolean {
  const key = attachmentKey(part);
  return key !== undefined && recordedAttachmentKeys.has(key);
}

/**
 * Record every readable attachment the user sent natively in a request the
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
): void {
  if (parseProviderError(error).code !== REQUEST_TOO_LARGE_ERROR.code) return;
  recordOversizedAttachments(messages);
}

/** Forget every recorded attachment. Tests only. */
export function resetOversizedAttachmentsForTesting(): void {
  recordedAttachmentKeys.clear();
}
