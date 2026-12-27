import { attachmentTokenEstimate } from "../../chat/message-part-parsing.ts";
import { execPrivateRegExp, replacePrivateRegExp } from "#veryfront/security/private-regexp.ts";
import { createPrivateTextDecoder } from "#veryfront/security/private-text.ts";
import { flatMapPrivateArray, mapPrivateArray } from "#veryfront/security/private-array.ts";
import {
  type ChatUiMessage,
  type FileUIPartWithUpload,
  isTextPreviewFile,
} from "../../chat/types.ts";
import { NETWORK_ERROR } from "#veryfront/errors";
import { isGenuineUserTurnMessage } from "./runtime-message-origin.ts";

const MAX_INLINE_FILE_CONTENT_CHARS = 200_000;
const MAX_TOTAL_INLINE_FILE_CONTENT_CHARS = 400_000;
const DEFAULT_RUNTIME_FILE_CONTENT_FETCH_TIMEOUT_MS = 15_000;

/** Input payload for runtime file URL resolver. */
export type RuntimeFileUrlResolverInput = {
  uploadId: string;
  part: FileUIPartWithUpload;
  message: ChatUiMessage;
};

/** Public API contract for runtime file URL resolver. */
export type RuntimeFileUrlResolver = (
  input: RuntimeFileUrlResolverInput,
) => Promise<string | undefined>;

/** Input payload for runtime file content fetcher. */
export type RuntimeFileContentFetcherInput = {
  url: string;
  mediaType: string;
  filename?: string;
  uploadId?: string;
  uploadPath?: string;
  abortSignal?: AbortSignal;
  timeoutMs?: number;
  part: FileUIPartWithUpload;
  message: ChatUiMessage;
};

/** Public API contract for runtime file content fetcher. */
export type RuntimeFileContentFetcher = (
  input: RuntimeFileContentFetcherInput,
) => Promise<string | undefined>;

/** Creates a safe runtime file content fetcher. */
export function createRuntimeFileContentFetcher(
  options: {
    trustedUrls?: ReadonlySet<string>;
    abortSignal?: AbortSignal;
    timeoutMs?: number;
  } = {},
): RuntimeFileContentFetcher {
  const trustedUrls = options.trustedUrls;
  return async (input) => {
    if (!isFetchableRuntimeFileContentUrl(input.url, trustedUrls)) {
      return undefined;
    }

    const abortSignal = input.abortSignal ?? options.abortSignal;
    const timeoutMs = input.timeoutMs ?? options.timeoutMs;
    return await fetchRuntimeTextFileContent({
      ...input,
      ...(abortSignal ? { abortSignal } : {}),
      ...(timeoutMs != null ? { timeoutMs } : {}),
    });
  };
}

/** Details of an upload whose url could not be resolved. */
export type UnresolvableRuntimeAttachment = {
  uploadId: string;
  filename?: string;
  mediaType?: string;
  error: unknown;
};

/** Only a matching relative Studio proxy path identifies the upload's project. */
export function studioUploadProjectId(url: string, uploadId: string): string | undefined {
  const match = execPrivateRegExp(
    /^\/api\/projects\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})\/uploads\/([A-Za-z0-9_-]{1,128})(?:[?#].*)?$/,
    url,
  );
  return match && match[2] === uploadId ? match[1] : undefined;
}

/** Resolves runtime message file urls. */
export async function resolveRuntimeMessageFileUrls(
  messages: readonly ChatUiMessage[],
  resolveFileUrl: RuntimeFileUrlResolver,
  options: {
    abortSignal?: AbortSignal;
    onUnresolvableAttachment?: (attachment: UnresolvableRuntimeAttachment) => void;
  } = {},
): Promise<ChatUiMessage[]> {
  const urlByUpload = new Map<string, Promise<string | undefined>>();
  const reportedUploads = new Set<string>();

  return Promise.all(
    mapPrivateArray(messages, async (message) => {
      if (!message.parts.some((part) => getUploadId(part))) {
        return message;
      }

      const parts = await Promise.all(
        mapPrivateArray(message.parts, async (part) => {
          const uploadId = getUploadId(part);
          if (!uploadId) return [part];

          // A denied or ownerless reference must not supply the result for a different project.
          const owner = studioUploadProjectId(getStringField(part, "url") ?? "", uploadId);
          const uploadKey = `${owner ?? ""}:${uploadId}`;
          let urlPromise = urlByUpload.get(uploadKey);
          if (!urlPromise) {
            // The async wrapper is load-bearing: a resolver that throws
            // SYNCHRONOUSLY (validation, client setup) would otherwise escape
            // the catch below, reject Promise.all and fail the whole turn --
            // the exact failure this degrade exists to prevent.
            urlPromise = (async () =>
              await resolveFileUrl({
                uploadId,
                part: toResolverPart(part, uploadId),
                message,
              }))();
            urlByUpload.set(uploadKey, urlPromise);
          }

          let signedUrl: string | undefined;
          try {
            signedUrl = await urlPromise;
          } catch (error) {
            // Caller aborts stay hard failures; an upload whose url cannot be
            // resolved degrades to a reference-only part plus a note so the
            // turn still runs and the model knows a file was there.
            if (options.abortSignal?.aborted) throw error;

            const filename = getStringField(part, "filename");
            if (!reportedUploads.has(uploadKey)) {
              reportedUploads.add(uploadKey);
              const mediaType = getMediaType(part);
              options.onUnresolvableAttachment?.({
                uploadId,
                ...(filename ? { filename } : {}),
                ...(mediaType ? { mediaType } : {}),
                error,
              });
            }

            return [
              toUnresolvedUploadPart(part, uploadId),
              {
                type: "text",
                text: `[attachment unavailable: ${filename ?? uploadId}]`,
              } as ChatUiMessage["parts"][number],
            ];
          }
          if (!signedUrl) return [normalizeUploadedFilePart(part, uploadId)];

          return [{
            ...normalizeUploadedFilePart(part, uploadId),
            url: signedUrl,
          }];
        }),
      );

      // Array.prototype.flat is observable: project code can replace it, and it
      // would receive the raw message parts. This file already uses
      // mapPrivateArray for that reason, so the flatten stays private too.
      //
      // flatMapPrivateArray appends into one output array. Folding with
      // concatPrivateArrays instead recopies the whole prefix per part, which is
      // quadratic -- the hosted schema allows 1,000 parts per message across
      // 1,000 messages, so a legitimate attachment history reaches hundreds of
      // millions of element copies before the provider request is even built.
      return { ...message, parts: flatMapPrivateArray(parts, (group) => group) };
    }),
  );
}

/** Fetches text attachment bodies and adds them as adjacent text parts. */
export async function inlineRuntimeMessageFileContents(
  messages: readonly ChatUiMessage[],
  fetchFileContent: RuntimeFileContentFetcher = createRuntimeFileContentFetcher(),
  options: {
    abortSignal?: AbortSignal;
    fetchTimeoutMs?: number;
  } = {},
): Promise<ChatUiMessage[]> {
  const contentByUrl = new Map<string, Promise<InlineFileContent | undefined>>();
  const newestUserMessageIndex = findNewestUserMessageIndex(messages);
  const inlineTextByPart = new Map<string, string>();
  let remainingBudget = MAX_TOTAL_INLINE_FILE_CONTENT_CHARS;

  function contentForFile(file: FileUIPartWithUpload, message: ChatUiMessage) {
    let contentPromise = contentByUrl.get(file.url);
    if (!contentPromise) {
      contentPromise = fetchFileContent({
        url: file.url,
        mediaType: file.mediaType,
        ...(file.filename ? { filename: file.filename } : {}),
        ...(file.uploadId ? { uploadId: file.uploadId } : {}),
        ...(file.uploadPath ? { uploadPath: file.uploadPath } : {}),
        ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
        ...(options.fetchTimeoutMs != null ? { timeoutMs: options.fetchTimeoutMs } : {}),
        part: file,
        message,
      }).then(normalizeInlineFileContent);
      contentByUrl.set(file.url, contentPromise);
    }

    return contentPromise;
  }

  function recordInlineFailure(
    error: unknown,
    file: FileUIPartWithUpload,
    messageIndex: number,
    partIndex: number,
  ): void {
    // Attachments on the newest user message must stay hard failures, and
    // caller aborts always propagate; stale history attachments degrade.
    if (messageIndex === newestUserMessageIndex || options.abortSignal?.aborted) throw error;
    inlineTextByPart.set(
      `${messageIndex}:${partIndex}`,
      `[attachment unavailable: ${file.filename ?? file.uploadId ?? "file"}]`,
    );
  }

  function storeInlineContent(
    file: FileUIPartWithUpload,
    inlineContent: InlineFileContent,
    messageIndex: number,
    partIndex: number,
  ): void {
    let content = inlineContent.content;
    let truncated = inlineContent.truncated;
    if (content.length > remainingBudget) {
      content = content.slice(0, remainingBudget);
      truncated = true;
    }
    remainingBudget -= content.length;

    inlineTextByPart.set(
      `${messageIndex}:${partIndex}`,
      buildInlineFileContentText(
        file,
        truncated ? `${content}\n\n[Attachment content truncated]` : content,
      ),
    );
  }

  // Allocate the aggregate inline budget newest-first so the most recent
  // attachments win, then skip fetching entirely once the budget is spent.
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex--) {
    const message = messages[messageIndex]!;
    for (let partIndex = 0; partIndex < message.parts.length; partIndex++) {
      const file = getInlineableFilePart(message.parts[partIndex]);
      if (!file) continue;
      if (remainingBudget <= 0) {
        inlineTextByPart.set(
          `${messageIndex}:${partIndex}`,
          "[attachment content omitted: inline budget exceeded]",
        );
        continue;
      }
      const contentPromise = contentForFile(file, message);
      let inlineContent: InlineFileContent | undefined;
      try {
        inlineContent = await contentPromise;
      } catch (error) {
        recordInlineFailure(error, file, messageIndex, partIndex);
        continue;
      }
      if (!inlineContent) continue;
      storeInlineContent(file, inlineContent, messageIndex, partIndex);
    }
  }

  return mapPrivateArray(messages, (message, messageIndex) => {
    if (!message.parts.some((part) => shouldInlineFileContent(part))) {
      return message;
    }

    const parts: ChatUiMessage["parts"] = [];
    for (let partIndex = 0; partIndex < message.parts.length; partIndex++) {
      parts.push(message.parts[partIndex]!);

      const text = inlineTextByPart.get(`${messageIndex}:${partIndex}`);
      if (text) {
        parts.push({ type: "text", text });
      }
    }

    return { ...message, parts };
  });
}

type InlineFileContent = {
  content: string;
  truncated: boolean;
};

function findNewestUserMessageIndex(messages: readonly ChatUiMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index] && isGenuineUserTurnMessage(messages[index]!)) {
      return index;
    }
  }
  return -1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getStringField(part: unknown, key: string): string | undefined {
  if (!isRecord(part)) return undefined;

  const value = part[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function getUploadId(part: unknown): string | undefined {
  if (!isRecord(part) || (part.type !== "file" && part.type !== "image")) {
    return undefined;
  }

  return getStringField(part, "uploadId") ?? getStringField(part, "upload_id");
}

function getUploadPath(part: unknown): string | undefined {
  return getStringField(part, "uploadPath") ?? getStringField(part, "upload_path");
}

function getMediaType(part: unknown): string | undefined {
  return getStringField(part, "mediaType") ?? getStringField(part, "media_type");
}

function normalizeUploadedFilePart(
  part: ChatUiMessage["parts"][number],
  uploadId: string,
): ChatUiMessage["parts"][number] {
  if (!isRecord(part)) return part;

  const partRecord: Record<string, unknown> = part;
  const partType = partRecord.type;
  if (partType !== "file" && partType !== "image") return part;

  const mediaType = getMediaType(part);
  const url = getStringField(part, "url");
  if (!mediaType || !url) return part;

  const filename = getStringField(part, "filename");
  const uploadPath = getStringField(part, "uploadPath") ?? getStringField(part, "upload_path");

  return {
    type: partType === "image" ? "image" : "file",
    mediaType,
    url,
    ...(filename ? { filename } : {}),
    uploadId,
    ...(uploadPath ? { uploadPath } : {}),
    ...attachmentTokenEstimate(part),
  } as ChatUiMessage["parts"][number];
}

function toUnresolvedUploadPart(
  part: ChatUiMessage["parts"][number],
  uploadId: string,
): ChatUiMessage["parts"][number] {
  if (!isRecord(part)) return part;

  const partRecord: Record<string, unknown> = part;
  const partType = partRecord.type;
  if (partType !== "file" && partType !== "image") return part;

  const mediaType = getMediaType(part);
  const filename = getStringField(part, "filename");
  const uploadPath = getUploadPath(part);

  // The url is dropped on purpose: a resolver failure means the previous
  // signed url is dead, and handing it to a provider fails a second time.
  return {
    type: partType === "image" ? "image" : "file",
    ...(mediaType ? { mediaType } : {}),
    ...(filename ? { filename } : {}),
    uploadId,
    ...(uploadPath ? { uploadPath } : {}),
  } as ChatUiMessage["parts"][number];
}

function shouldInlineFileContent(part: unknown): boolean {
  return getInlineableFilePart(part) !== null;
}

function getInlineableFilePart(part: unknown): FileUIPartWithUpload | null {
  if (!isRecord(part) || part.type !== "file") return null;

  const mediaType = getMediaType(part);
  const url = getStringField(part, "url");
  if (!mediaType || !url) return null;

  const filename = getStringField(part, "filename");
  if (!isTextPreviewFile(filename, mediaType)) return null;

  return {
    type: "file",
    mediaType,
    url,
    ...(filename ? { filename } : {}),
    ...(getUploadId(part) ? { uploadId: getUploadId(part) } : {}),
    ...(getUploadPath(part) ? { uploadPath: getUploadPath(part) } : {}),
  };
}

async function fetchRuntimeTextFileContent(
  input: RuntimeFileContentFetcherInput,
): Promise<string | undefined> {
  const timeoutMs = input.timeoutMs ?? DEFAULT_RUNTIME_FILE_CONTENT_FETCH_TIMEOUT_MS;
  const fetchSignal = createRuntimeFileContentFetchSignal(input.abortSignal, timeoutMs);
  const response = await waitForRuntimeFileContentFetchOperation(
    fetch(input.url, { signal: fetchSignal.signal }),
    input,
    fetchSignal,
    timeoutMs,
  );
  if (!response.ok) {
    const statusText = response.statusText ? " " + response.statusText : "";
    throw NETWORK_ERROR.create({
      detail: `Failed to fetch text attachment content${
        formatFileContentFetchLabel(input)
      }: HTTP ${response.status}${statusText}`,
    });
  }
  return await readRuntimeTextFileContent(response, input, fetchSignal, timeoutMs);
}

async function readRuntimeTextFileContent(
  response: Response,
  input: RuntimeFileContentFetcherInput,
  fetchSignal: ReturnType<typeof createRuntimeFileContentFetchSignal>,
  timeoutMs: number,
): Promise<string | undefined> {
  if (!response.body) {
    return "";
  }

  const reader = response.body.getReader();
  const decoder = createPrivateTextDecoder();
  let content = "";
  let shouldCancelReader = false;

  try {
    while (content.length <= MAX_INLINE_FILE_CONTENT_CHARS) {
      const result = await waitForRuntimeFileContentFetchOperation(
        reader.read(),
        input,
        fetchSignal,
        timeoutMs,
      );
      if (result.done) {
        return appendRuntimeTextContentUntilInlineLimit(content, decoder.decode()).content;
      }

      const nextContent = appendRuntimeTextContentUntilInlineLimit(
        content,
        decoder.decode(result.value, { stream: true }),
      );
      content = nextContent.content;
      if (nextContent.reachedLimit) {
        shouldCancelReader = true;
        return content;
      }
    }

    return content;
  } finally {
    if (shouldCancelReader || fetchSignal.signal.aborted) {
      void reader.cancel().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore release failures after cancellation has already been requested.
    }
  }
}

function appendRuntimeTextContentUntilInlineLimit(
  content: string,
  decoded: string,
): { content: string; reachedLimit: boolean } {
  const readLimit = MAX_INLINE_FILE_CONTENT_CHARS + 1;
  const remainingChars = readLimit - content.length;
  if (decoded.length >= remainingChars) {
    return {
      content: `${content}${decoded.slice(0, Math.max(0, remainingChars))}`,
      reachedLimit: true,
    };
  }

  return { content: `${content}${decoded}`, reachedLimit: false };
}

/** Composes abort signals manually for runtimes without AbortSignal.any (Node < 20.3). */
export function composeAbortSignals(signals: readonly AbortSignal[]): AbortSignal {
  const controller = new AbortController();
  const removeListeners: Array<() => void> = [];
  const detachAll = () => {
    for (const removeListener of removeListeners) {
      removeListener();
    }
    removeListeners.length = 0;
  };
  for (const signal of signals) {
    if (signal.aborted) {
      detachAll();
      controller.abort(signal.reason);
      return controller.signal;
    }
    const onAbort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    removeListeners.push(() => signal.removeEventListener("abort", onAbort));
  }
  // Detach listeners from the still-pending source signals once any of them
  // fires, so long-lived caller signals don't accumulate stale listeners.
  controller.signal.addEventListener("abort", detachAll, { once: true });
  return controller.signal;
}

function anyAbortSignal(signals: readonly AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([...signals]);
  }
  return composeAbortSignals(signals);
}

function createRuntimeFileContentFetchSignal(
  abortSignal: AbortSignal | undefined,
  timeoutMs: number,
): {
  signal: AbortSignal;
  wasAbortedByCaller: () => boolean;
  didTimeout: () => boolean;
} {
  const timeoutSignal = AbortSignal.timeout(Math.max(0, timeoutMs));
  if (!abortSignal) {
    return {
      signal: timeoutSignal,
      wasAbortedByCaller: () => false,
      didTimeout: () => timeoutSignal.aborted,
    };
  }

  return {
    signal: anyAbortSignal([abortSignal, timeoutSignal]),
    wasAbortedByCaller: () => abortSignal.aborted,
    didTimeout: () => timeoutSignal.aborted,
  };
}

async function waitForRuntimeFileContentFetchOperation<T>(
  operation: Promise<T>,
  input: RuntimeFileContentFetcherInput,
  fetchSignal: ReturnType<typeof createRuntimeFileContentFetchSignal>,
  timeoutMs: number,
): Promise<T> {
  let abortError: Error | undefined;
  let removeAbortListener = () => {};
  const abortPromise = new Promise<never>((_, reject) => {
    const rejectAbort = () => {
      abortError = createRuntimeFileContentAbortError(
        input,
        fetchSignal,
        timeoutMs,
      );
      reject(abortError);
    };
    if (fetchSignal.signal.aborted) {
      rejectAbort();
      return;
    }

    fetchSignal.signal.addEventListener("abort", rejectAbort, { once: true });
    removeAbortListener = () => fetchSignal.signal.removeEventListener("abort", rejectAbort);
  });

  try {
    return await Promise.race([operation, abortPromise]);
  } catch (error) {
    if (error === abortError) {
      throw error;
    }
    const abortFailure = createRuntimeFileContentAbortError(
      input,
      fetchSignal,
      timeoutMs,
      error,
    );
    if (abortFailure) {
      throw abortFailure;
    }
    throw error;
  } finally {
    removeAbortListener();
  }
}

function createRuntimeFileContentAbortError(
  input: RuntimeFileContentFetcherInput,
  fetchSignal: ReturnType<typeof createRuntimeFileContentFetchSignal>,
  timeoutMs: number,
  cause?: unknown,
): Error | undefined {
  if (fetchSignal.wasAbortedByCaller()) {
    return new Error(
      `Failed to fetch text attachment content${
        formatFileContentFetchLabel(input)
      }: request aborted`,
      { cause },
    );
  }
  if (fetchSignal.didTimeout()) {
    return new Error(
      `Failed to fetch text attachment content${
        formatFileContentFetchLabel(input)
      }: request timed out after ${timeoutMs}ms`,
      { cause },
    );
  }
  return undefined;
}

function formatFileContentFetchLabel(input: RuntimeFileContentFetcherInput): string {
  const label = input.filename ?? input.uploadId ?? input.uploadPath;
  return label ? ` for ${label}` : "";
}

function isFetchableRuntimeFileContentUrl(
  url: string,
  trustedUrls: ReadonlySet<string> | undefined,
): boolean {
  if (url.startsWith("data:")) {
    return true;
  }

  return trustedUrls?.has(url) ?? false;
}

function normalizeInlineFileContent(content: string | undefined): InlineFileContent | undefined {
  if (!content || content.trim().length === 0) return undefined;

  if (content.length <= MAX_INLINE_FILE_CONTENT_CHARS) {
    return { content, truncated: false };
  }

  return { content: content.slice(0, MAX_INLINE_FILE_CONTENT_CHARS), truncated: true };
}

function escapeXmlAttr(value: string): string {
  let escaped = replacePrivateRegExp(/&/g, value, "&amp;");
  escaped = replacePrivateRegExp(/"/g, escaped, "&quot;");
  escaped = replacePrivateRegExp(/</g, escaped, "&lt;");
  return replacePrivateRegExp(/>/g, escaped, "&gt;");
}

function buildInlineFileContentText(
  part: FileUIPartWithUpload,
  content: string,
): string {
  const name = part.filename ?? part.uploadId ?? "file";
  return `Attached file content:\n\n<file_content name="${escapeXmlAttr(name)}" type="${
    escapeXmlAttr(part.mediaType)
  }">\n${content}\n</file_content>`;
}

function toResolverPart(
  part: ChatUiMessage["parts"][number],
  uploadId: string,
): FileUIPartWithUpload {
  const normalized = normalizeUploadedFilePart(part, uploadId);
  if (isRecord(normalized) && normalized.type === "file") {
    return normalized as FileUIPartWithUpload;
  }

  return {
    type: "file",
    mediaType: getMediaType(part) ?? "application/octet-stream",
    url: getStringField(part, "url") ?? "",
    uploadId,
  };
}
