import {
  getVeryfrontCloudProjectSlug,
  isVeryfrontCloudEnabled,
} from "#veryfront/platform/cloud/resolver.ts";
import { CONFIG_INVALID } from "#veryfront/errors";
import { VeryfrontCloudBlobStorage } from "#veryfront/workflow/blob/veryfront-cloud-storage.ts";
import { serverLogger } from "#veryfront/utils";
import { runWithRagStoreAbortSignal } from "./host-rag-store.ts";
import { MAX_TEXT_LENGTH } from "./rag-document-size.ts";
import type { RagDocumentMeta, RagStore } from "./types.ts";
import { extractUploadText, UploadTextTooLarge } from "./upload-loader.ts";
import * as nodeBuffer from "node:buffer";
import { resolveValidatedRequest } from "#veryfront/security/input-validation/handler.ts";
import {
  isRequestBodyTooLargeError,
  readBodyBytesWithLimit,
} from "#veryfront/security/input-validation/limits.ts";
import { isSafeBlobId } from "#veryfront/workflow/blob/blob-id.ts";

const FileCtor = globalThis.File ??
  (nodeBuffer as typeof nodeBuffer & { File: typeof File }).File;

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB
const MAX_FILE_NAME_LENGTH = 200;
const CLOUD_UPLOAD_PREFIX = ".veryfront/rag/uploads/";

const MIME_TO_TYPE: Record<string, string> = {
  "text/plain": "txt",
  "text/markdown": "md",
  "text/mdx": "mdx",
  "text/csv": "csv",
  "text/html": "html",
  "text/xml": "xml",
  "application/csv": "csv",
  "application/pdf": "pdf",
  "application/rtf": "rtf",
  "application/json": "json",
  "application/epub+zip": "epub",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/msword": "doc",
  "application/vnd.ms-excel": "xls",
  "application/vnd.ms-powerpoint": "ppt",
};

const EXT_TO_TYPE: Record<string, string> = {
  txt: "txt",
  md: "md",
  mdx: "mdx",
  csv: "csv",
  html: "html",
  htm: "html",
  xml: "xml",
  pdf: "pdf",
  rtf: "rtf",
  json: "json",
  epub: "epub",
  docx: "docx",
  xlsx: "xlsx",
  pptx: "pptx",
  doc: "doc",
  xls: "xls",
  ppt: "ppt",
};

function normalizeMediaType(value: string): string {
  return value.split(";", 1)[0]?.trim() ?? "";
}

function inferType(file: File): string | null {
  const fromMime = MIME_TO_TYPE[normalizeMediaType(file.type)];
  if (fromMime) return fromMime;
  const ext = file.name.split(".").pop()?.toLowerCase();
  return EXT_TO_TYPE[ext ?? ""] ?? null;
}

const TYPE_TO_MIME: Record<string, string> = Object.fromEntries(
  Object.entries(MIME_TO_TYPE).map(([mime, type]) => [type, mime]),
);

function typeToMime(type: string): string {
  return TYPE_TO_MIME[type] ?? "text/plain";
}

/**
 * Sanitize an uploaded file name to prevent stored XSS.
 *
 * Strips path traversal components, HTML/script characters, and control
 * characters. The result is safe to store, render in UI, and interpolate
 * into LLM prompts without HTML-encoding.
 */
function sanitizeFileName(raw: string): string {
  const sanitized = raw
    .replace(/[/\\]/g, "_") // strip path separators
    .replace(/[<>"'`&]/g, "") // strip HTML-significant characters (incl. & for entity injection)
    // deno-lint-ignore no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, "") // strip control characters
    .trim()
    .slice(0, MAX_FILE_NAME_LENGTH);

  return sanitized || "untitled";
}

export type UploadAuthorizationResult = boolean | Response;

export type UploadAuthorize = (
  request: Request,
) => UploadAuthorizationResult | Promise<UploadAuthorizationResult>;

export type UploadHandlerAuthConfig =
  | { type: "none"; allowUnauthenticated: true }
  | { authorize: UploadAuthorize };

export interface UploadHandlerConfig {
  maxFileSize?: number;
  maxBodySize?: number;
  maxExtractedTextBytes?: number;
  maxListItems?: number;
  auth: UploadHandlerAuthConfig;
}

const MAX_CONCURRENT_URL_LOOKUPS = 5;

function validateUploadLimit(name: string, value: number, maximum = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw CONFIG_INVALID.create({ detail: `Invalid createUploadHandler ${name}` });
  }
}

function isUpload(document: RagDocumentMeta): boolean {
  return document.source.startsWith("upload:");
}

function pageNumber(value: string | null, fallback: number): number {
  if (value === null) return fallback;
  const parsed = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(parsed) ? parsed : -1;
}

async function readUploadForm(request: Request, maxBodySize: number): Promise<FormData | Response> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data\s*;/i.test(contentType)) {
    return Response.json({ error: "Expected multipart form data" }, { status: 415 });
  }
  try {
    const bytes = await readBodyBytesWithLimit(request, maxBodySize);
    return await new Response(new Uint8Array(bytes), {
      headers: { "content-type": contentType },
    }).formData();
  } catch (error) {
    request.signal.throwIfAborted();
    if (isRequestBodyTooLargeError(error)) {
      return Response.json({ error: "Upload body too large" }, { status: 413 });
    }
    return Response.json({ error: "Invalid multipart form data" }, { status: 400 });
  }
}

function resolveUploadAuthorize(
  auth: UploadHandlerAuthConfig | undefined,
): UploadAuthorize | null {
  if (auth === undefined) {
    throw CONFIG_INVALID.create({
      detail: "createUploadHandler requires auth: { authorize } or " +
        "auth: { type: 'none', allowUnauthenticated: true }.",
    });
  }

  if ("type" in auth) {
    if (auth.type === "none" && auth.allowUnauthenticated === true) return null;
    throw CONFIG_INVALID.create({
      detail: "createUploadHandler auth type 'none' requires allowUnauthenticated: true.",
    });
  }

  if (typeof auth.authorize === "function") return auth.authorize;

  throw CONFIG_INVALID.create({
    detail: "createUploadHandler auth must be { authorize } or " +
      "{ type: 'none', allowUnauthenticated: true }.",
  });
}

async function authorizeUploadRequest(
  request: Request | undefined,
  authorize: UploadAuthorize | null,
): Promise<Response | null> {
  if (!authorize) return null;
  if (!request) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const result = await authorize(request);
  if (result instanceof Response) return result;
  if (result !== true) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  return null;
}

async function enrichUploadsWithSourceUrls(
  uploads: Awaited<ReturnType<RagStore["listDocuments"]>>,
): Promise<Awaited<ReturnType<RagStore["listDocuments"]>>> {
  const sourceBlobStorage = getSourceBlobStorage();
  if (!sourceBlobStorage) return uploads;

  // Resolve signed URLs with bounded concurrency to avoid thundering herd
  // against the uploads API when the document list is large.
  const urlMap = new Map<string, string>();
  for (let i = 0; i < uploads.length; i += MAX_CONCURRENT_URL_LOOKUPS) {
    const batch = uploads.slice(i, i + MAX_CONCURRENT_URL_LOOKUPS);
    const results = await Promise.allSettled(
      batch.map(async (upload) => {
        const blob = await sourceBlobStorage.stat(upload.id);
        if (blob?.url) urlMap.set(upload.id, blob.url);
      }),
    );
    for (const result of results) {
      if (result.status === "rejected") {
        serverLogger.warn("Upload source URL lookup failed:", result.reason);
      }
    }
  }

  return uploads.map((upload) => {
    const url = urlMap.get(upload.id);
    return url ? { ...upload, url } : upload;
  });
}

function getSourceBlobStorage(): VeryfrontCloudBlobStorage | null {
  return isVeryfrontCloudEnabled() && getVeryfrontCloudProjectSlug()
    ? new VeryfrontCloudBlobStorage({ prefix: CLOUD_UPLOAD_PREFIX })
    : null;
}

interface UploadRegistryItem {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  url?: string;
}

function toUploadRegistryItem(upload: RagDocumentMeta): UploadRegistryItem {
  return {
    id: upload.id,
    name: upload.title,
    mediaType: typeToMime(upload.type),
    size: upload.size ?? 0,
    ...(upload.url ? { url: upload.url } : {}),
  };
}

/**
 * Recover route params from a pages-router context.
 *
 * The app router passes them as a second argument; the pages executor puts them
 * on the context it passes as the only argument, as `Record<string, string |
 * string[]>` for catch-all segments. Without this a handler mounted at
 * `pages/api/uploads/[id].ts` loses its id and falls back to the `?id=` query
 * that a dynamic route does not use.
 */
function paramsFromContext(
  candidate: unknown,
): { params: Record<string, string> } | undefined {
  if (typeof candidate !== "object" || candidate === null) return undefined;
  let raw: unknown;
  try {
    raw = (candidate as Record<string, unknown>).params;
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string") params[key] = value;
    else if (Array.isArray(value)) params[key] = value.join("/");
  }
  return { params };
}

function resolveDeleteId(
  request: Request,
  context?: { params?: Record<string, string> },
): string {
  // The pages executor passes no second argument, so a route mounted there has
  // no `params`. The `?id=` query fallback below is the documented form anyway.
  const fromParams = context?.params?.id;
  if (fromParams) return fromParams;

  const fromQuery = new URL(request.url).searchParams.get("id");
  return fromQuery ?? "";
}

/**
 * Creates HTTP route handlers for upload, listing, and deletion.
 *
 * Pass `auth: { authorize }` to protect these handlers before they read
 * request bodies or access the RAG store. For local development, pass
 * `auth: { type: "none", allowUnauthenticated: true }` to explicitly allow
 * unauthenticated upload routes. Omitting `auth` is rejected during handler
 * construction so a missing configuration cannot expose an upload endpoint.
 *
 * Returns `{ POST, GET, DELETE }` handlers compatible with file-based routing.
 * POST accepts multipart form data with a `file` field, extracts text via
 * `loadUpload`, and ingests into the provided RAG store. When Veryfront Cloud
 * bootstrap is present, the original binary is also stored in the project's
 * uploads store via the cloud adapter. GET returns the upload list. DELETE
 * removes an upload by ID from the `id` query parameter or route params.
 *
 * @example
 * ```ts
 * // app/api/uploads/route.ts
 * import { createUploadHandler } from "veryfront/embedding";
 * import { getEnv } from "veryfront";
 * import { store } from "lib/store.ts";
 *
 * export const maxBodySize = 10 * 1024 * 1024 + 64 * 1024;
 *
 * export const { POST, GET, DELETE } = createUploadHandler(store, {
 *   auth: {
 *     authorize: (request) => {
 *       const token = getEnv("UPLOAD_TOKEN");
 *       return token !== undefined &&
 *         request.headers.get("authorization") === `Bearer ${token}`;
 *     },
 *   },
 * });
 * ```
 */
export function createUploadHandler(
  store: RagStore,
  config: UploadHandlerConfig,
) {
  // Keep the runtime guard even though TypeScript requires the config: plain
  // JavaScript consumers must fail with the same actionable configuration error.
  const authorize = resolveUploadAuthorize(config?.auth);
  const {
    maxFileSize = MAX_FILE_SIZE,
    maxBodySize = maxFileSize + 64 * 1024,
    maxExtractedTextBytes = MAX_TEXT_LENGTH,
    maxListItems = 100,
  } = config;
  validateUploadLimit("maxFileSize", maxFileSize);
  validateUploadLimit("maxBodySize", maxBodySize);
  validateUploadLimit("maxExtractedTextBytes", maxExtractedTextBytes, MAX_TEXT_LENGTH);
  validateUploadLimit("maxListItems", maxListItems, 1000);

  async function POST(request: Request): Promise<Response> {
    try {
      const unauthorized = await authorizeUploadRequest(request, authorize);
      if (unauthorized) return unauthorized;

      const formData = await readUploadForm(request, maxBodySize);
      if (formData instanceof Response) return formData;
      const file = formData.get("file");

      if (!file || !(file instanceof FileCtor)) {
        return Response.json({ error: "No file provided" }, { status: 400 });
      }

      if (file.size > maxFileSize) {
        return Response.json(
          { error: `File exceeds ${Math.round(maxFileSize / 1024 / 1024)} MB limit` },
          { status: 400 },
        );
      }

      const fileType = inferType(file);
      if (!fileType) {
        return Response.json(
          { error: `Unsupported file type: ${sanitizeFileName(file.type || file.name)}` },
          { status: 400 },
        );
      }

      const buffer = await file.arrayBuffer();
      const text = await extractUploadText(
        buffer,
        typeToMime(fileType),
        maxExtractedTextBytes,
        request.signal,
      );
      request.signal.throwIfAborted();
      if (!text.trim()) {
        return Response.json(
          { error: "No text could be extracted from file" },
          { status: 400 },
        );
      }

      // Sanitize file name: strip path components, HTML characters, and
      // control characters to prevent stored XSS via filenames rendered in UI.
      const safeName = sanitizeFileName(file.name);
      const mediaType = normalizeMediaType(file.type) || typeToMime(fileType);

      const id = await runWithRagStoreAbortSignal(
        request.signal,
        () =>
          store.ingest(safeName, text, {
            source: `upload:${safeName}`,
            type: fileType,
            size: file.size,
          }),
      );

      try {
        request.signal.throwIfAborted();
        const sourceBlobStorage = getSourceBlobStorage();
        if (sourceBlobStorage) {
          await sourceBlobStorage.put(file, {
            id,
            mimeType: mediaType,
            metadata: {
              originalName: safeName,
              source: `upload:${safeName}`,
              title: safeName,
              type: fileType,
            },
          });
        }
      } catch (error) {
        try {
          await store.removeDocument(id);
        } catch (cleanupError) {
          serverLogger.warn("Upload rollback failed:", cleanupError);
        }
        throw error;
      }

      return Response.json({
        id,
        name: safeName,
        mediaType,
        size: file.size,
      });
    } catch (error) {
      if (request.signal.aborted) {
        return Response.json({ error: "Upload cancelled" }, { status: 499 });
      }
      if (error instanceof UploadTextTooLarge) {
        return Response.json({ error: "Extracted text too large" }, { status: 413 });
      }
      serverLogger.error("Upload failed:", error);
      return Response.json({ error: "Upload failed" }, { status: 500 });
    }
  }

  async function GET(request?: Request): Promise<Response> {
    try {
      const unauthorized = await authorizeUploadRequest(request, authorize);
      if (unauthorized) return unauthorized;

      const params = request ? new URL(request.url).searchParams : new URLSearchParams();
      const limit = pageNumber(params.get("limit"), maxListItems);
      const offset = pageNumber(params.get("offset"), 0);
      if (limit < 1 || limit > maxListItems || offset < 0) {
        return Response.json({ error: "Invalid upload page" }, { status: 400 });
      }
      const uploads = (await store.listDocuments()).filter(isUpload)
        .sort((a, b) => b.createdAt - a.createdAt);
      const page = await enrichUploadsWithSourceUrls(uploads.slice(offset, offset + limit));
      return Response.json({
        items: page.map(toUploadRegistryItem),
        total: uploads.length,
        offset,
        limit,
        hasMore: offset + limit < uploads.length,
      });
    } catch (error) {
      serverLogger.error("Upload list failed:", error);
      return Response.json({ error: "Failed to list uploads" }, { status: 500 });
    }
  }

  async function DELETE(
    request: Request,
    context?: { params?: Record<string, string> },
  ): Promise<Response> {
    try {
      const unauthorized = await authorizeUploadRequest(request, authorize);
      if (unauthorized) return unauthorized;

      const id = resolveDeleteId(request, context);
      if (!id) {
        return Response.json({ error: "Missing upload ID" }, { status: 400 });
      }

      const document = (await store.listDocuments()).find((item) => item.id === id);
      const sourceBlobStorage = getSourceBlobStorage();
      // A retry can find only the source left in the dedicated upload prefix.
      const found = document
        ? isUpload(document)
        : isSafeBlobId(id) && await sourceBlobStorage?.exists(id);
      if (!found) {
        return Response.json({ error: "Upload not found" }, { status: 404 });
      }
      // Cloud may still have file parts after removing the document record.
      await store.removeDocument(id);
      if (sourceBlobStorage) {
        try {
          await sourceBlobStorage.delete(id);
        } catch (error) {
          serverLogger.warn("Upload source blob cleanup failed:", error);
          return Response.json({ error: "Upload cleanup incomplete" }, { status: 502 });
        }
      }

      return Response.json({ success: true });
    } catch (error) {
      serverLogger.error("Upload delete failed:", error);
      return Response.json({ error: "Delete failed" }, { status: 500 });
    }
  }

  // Resolve at the boundary: these handlers read `formData`, `url` and headers,
  // so unwrapping at one use would leave the others reading the context.
  return {
    POST: (request: Request) => POST(resolveValidatedRequest(request)),
    GET: (request?: Request) => GET(request ? resolveValidatedRequest(request) : undefined),
    DELETE: (request: Request, context?: { params?: Record<string, string> }) =>
      DELETE(resolveValidatedRequest(request), context ?? paramsFromContext(request)),
  };
}
