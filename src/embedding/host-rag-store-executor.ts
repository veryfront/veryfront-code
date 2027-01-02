/**
 * Host side of the project worker RAG store bridge.
 *
 * Runs one store operation a project worker asked for, against the local JSON
 * store inside that project's directory. Everything in the call comes from
 * project code, so it is validated here: the configuration is reduced to its
 * known structured fields, and the store file and content directory must stay
 * inside the project directory the host supplies.
 *
 * @module embedding/host-rag-store-executor
 */

import { realPath } from "#veryfront/platform/compat/fs.ts";
import { isCanonicalNotFoundError } from "#veryfront/platform/compat/not-found-error.ts";
import { dirname } from "#veryfront/platform/compat/path/basic-operations.ts";
import { isAbsolute, relative, resolve } from "#veryfront/platform/compat/path/resolution.ts";
import {
  INVALID_ARGUMENT,
  isVeryfrontError,
  RAG_STORE_CORRUPT,
  RAG_STORE_UNAVAILABLE,
} from "#veryfront/errors";
import { serverLogger } from "#veryfront/utils";
import {
  HOST_RAG_STORE_OPERATIONS,
  type HostRagStoreConfig,
  type HostRagStoreOperation,
  type HostRagStoreRequest,
  ragDocumentFingerprint,
  runWithRagStoreAbortSignal,
} from "./host-rag-store.ts";
import { DEFAULT_CHUNK_MAX_CHARS, DEFAULT_CHUNK_OVERLAP } from "./chunk.ts";
import { validateRagDocumentSize } from "./rag-document-size.ts";
import { createLocalJsonRagStore } from "./rag-store.ts";
import type { ChunkOptions, RagDocumentMeta, RagSearchOptions, RagStore } from "./types.ts";

/** Result envelope returned to the worker. Structured data only. */
export type HostRagStoreResult =
  | { ok: true; value: unknown }
  | { ok: false; error: { slug: string; detail: string } };

const MAX_CONFIG_JSON_CHARS = 64 * 1024;
const MAX_PATH_CHARS = 4_096;
export const MAX_SHORT_TEXT_CHARS = 4_096;
/** An upstream error can quote a whole response body. */
const MAX_ERROR_DETAIL_CHARS = 4_096;
const MAX_CONTENT_EXTENSIONS = 64;
const MAX_EVALUATED_DOCUMENTS = 100_000;
const MAX_DOCUMENT_FINGERPRINT_CHARS = 32 * 1024;
const MAX_CACHED_STORES = 256;
const MIN_CHUNK_MAX_CHARS = 100;
const MAX_CHUNK_MAX_CHARS = 100_000;
const MAX_CHUNK_SEPARATORS = 16;

/** Errors whose identity the worker may rebuild from the result envelope. */
const FORWARDED_ERROR_SLUGS: ReadonlySet<string> = new Set([
  INVALID_ARGUMENT.slug,
  RAG_STORE_UNAVAILABLE.slug,
  RAG_STORE_CORRUPT.slug,
]);

const stores = new Map<string, RagStore>();

export function invalid(detail: string): Error {
  return INVALID_ARGUMENT.create({ detail });
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function requireString(value: unknown, name: string, maxChars: number): string {
  if (typeof value !== "string" || value.length > maxChars) {
    throw invalid(`RAG store ${name} must be a string of at most ${maxChars} characters`);
  }
  return value;
}

export function optionalString(
  record: Record<string, unknown>,
  key: string,
  maxChars: number,
): string | undefined {
  const value = record[key];
  return value === undefined ? undefined : requireString(value, key, maxChars);
}

function optionalFiniteNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw invalid(`RAG store ${key} must be a finite number`);
  }
  return value;
}

/** Resolve a project-relative path and refuse one that leaves the project. */
function resolveInsideProject(projectDir: string, path: string, name: string): string {
  if (path.length === 0 || path.includes("\0") || isAbsolute(path)) {
    throw invalid(
      `RAG store ${name} must be a relative path inside the project when the project runs in a worker`,
    );
  }
  const resolved = resolve(projectDir, path);
  const fromProject = relative(projectDir, resolved);
  if (
    fromProject.length === 0 || fromProject === ".." || fromProject.startsWith("../") ||
    fromProject.startsWith("..\\") || isAbsolute(fromProject)
  ) {
    throw invalid(`RAG store ${name} must stay inside the project directory`);
  }
  return resolved;
}

/** Real path of the nearest existing ancestor of `path`. */
async function nearestExistingRealPath(path: string): Promise<string> {
  let current = path;
  while (true) {
    try {
      return await realPath(current);
    } catch (error) {
      if (!isCanonicalNotFoundError(error)) throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
}

/** Refuse a path that a symbolic link carries outside the project. */
async function assertRealPathInsideProject(
  projectDir: string,
  path: string,
  name: string,
): Promise<void> {
  const realProjectDir = await realPath(projectDir);
  const realTarget = await nearestExistingRealPath(path);
  const fromProject = relative(realProjectDir, realTarget);
  if (
    fromProject === ".." || fromProject.startsWith("../") || fromProject.startsWith("..\\") ||
    isAbsolute(fromProject)
  ) {
    throw invalid(`RAG store ${name} must stay inside the project directory`);
  }
}

function optionalInteger(
  record: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw invalid(`RAG store chunkOptions.${key} must be an integer from ${min} to ${max}`);
  }
  return value;
}

/**
 * Chunk options the host will run. The overlap is at most half the chunk
 * size, so chunking a document produces at most about twice its text.
 */
function snapshotChunkOptions(value: unknown): ChunkOptions | undefined {
  if (value === undefined) return undefined;
  if (!isPlainRecord(value)) throw invalid("RAG store chunkOptions must be an object");

  const maxChars = optionalInteger(value, "maxChars", MIN_CHUNK_MAX_CHARS, MAX_CHUNK_MAX_CHARS);
  const maxOverlap = Math.floor((maxChars ?? DEFAULT_CHUNK_MAX_CHARS) / 2);
  // The default overlap can exceed half of a small chunk size, so it is capped too.
  const overlap = optionalInteger(value, "overlap", 0, maxOverlap) ??
    Math.min(DEFAULT_CHUNK_OVERLAP, maxOverlap);
  let separators: string[] | undefined;
  if (value.separators !== undefined) {
    if (!Array.isArray(value.separators) || value.separators.length > MAX_CHUNK_SEPARATORS) {
      throw invalid("RAG store chunkOptions.separators must be a short list of strings");
    }
    separators = value.separators.map((separator) =>
      requireString(separator, "chunkOptions.separators entry", 64)
    );
  }
  if (value.pageMarkers !== undefined && typeof value.pageMarkers !== "boolean") {
    throw invalid("RAG store chunkOptions.pageMarkers must be a boolean");
  }
  return {
    ...(maxChars === undefined ? {} : { maxChars }),
    overlap,
    ...(separators === undefined ? {} : { separators }),
    ...(value.pageMarkers === undefined ? {} : { pageMarkers: value.pageMarkers }),
  };
}

/** Copy a configuration from a worker as bounded structured data. */
export function snapshotConfigRecord(value: unknown): Record<string, unknown> {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    json = undefined;
  }
  if (json === undefined || json.length > MAX_CONFIG_JSON_CHARS) {
    throw invalid("RAG store configuration must be structured data of bounded size");
  }
  const record: unknown = JSON.parse(json);
  if (!isPlainRecord(record)) throw invalid("RAG store configuration must be an object");
  return record;
}

/** The backend, model and cloud model the project configured, when the worker sent them. */
export function snapshotRequested(value: unknown): HostRagStoreRequest {
  if (value === undefined) return { backend: "auto" };
  if (!isPlainRecord(value)) throw invalid("RAG store request must be an object");
  const { backend } = value;
  if (backend !== "auto" && backend !== "local-json" && backend !== "veryfront-cloud") {
    throw invalid("RAG store backend is invalid");
  }
  const model = optionalString(value, "model", MAX_SHORT_TEXT_CHARS);
  const cloudModel = optionalString(value, "cloudModel", MAX_SHORT_TEXT_CHARS);
  return {
    backend,
    ...(model === undefined ? {} : { model }),
    ...(cloudModel === undefined ? {} : { cloudModel }),
  };
}

/** Reduce a configuration record to the structured fields the host uses. */
export function snapshotConfig(record: Record<string, unknown>): HostRagStoreConfig {
  const model = requireString(record.model, "model", MAX_SHORT_TEXT_CHARS);
  const storagePath = optionalString(record, "storagePath", MAX_PATH_CHARS);
  const contentDir = optionalString(record, "contentDir", MAX_PATH_CHARS);
  const documentPrefix = optionalString(record, "documentPrefix", MAX_SHORT_TEXT_CHARS);
  const queryPrefix = optionalString(record, "queryPrefix", MAX_SHORT_TEXT_CHARS);
  const batchSize = optionalFiniteNumber(record, "batchSize");

  let contentExtensions: string[] | undefined;
  if (record.contentExtensions !== undefined) {
    if (
      !Array.isArray(record.contentExtensions) ||
      record.contentExtensions.length > MAX_CONTENT_EXTENSIONS
    ) {
      throw invalid("RAG store contentExtensions must be a short list of strings");
    }
    contentExtensions = record.contentExtensions.map((extension) =>
      requireString(extension, "contentExtensions entry", 64)
    );
  }
  const chunkOptions = snapshotChunkOptions(record.chunkOptions);

  return {
    model,
    backend: "local-json",
    ...(storagePath === undefined ? {} : { storagePath }),
    ...(contentDir === undefined ? {} : { contentDir }),
    ...(contentExtensions === undefined ? {} : { contentExtensions }),
    ...(chunkOptions === undefined ? {} : { chunkOptions }),
    ...(documentPrefix === undefined ? {} : { documentPrefix }),
    ...(queryPrefix === undefined ? {} : { queryPrefix }),
    ...(batchSize === undefined ? {} : { batchSize }),
  };
}

async function resolveStore(projectDir: string, config: HostRagStoreConfig): Promise<RagStore> {
  const storagePath = resolveInsideProject(
    projectDir,
    config.storagePath ?? "data/index.json",
    "storagePath",
  );
  await assertRealPathInsideProject(projectDir, dirname(storagePath), "storagePath");
  if (config.contentDir !== undefined) {
    const contentDir = resolveInsideProject(projectDir, config.contentDir, "contentDir");
    await assertRealPathInsideProject(projectDir, contentDir, "contentDir");
  }

  const key = `${projectDir}\0${JSON.stringify(config)}`;
  const cached = stores.get(key);
  if (cached) return cached;

  const store = createLocalJsonRagStore(config, projectDir);
  if (stores.size >= MAX_CACHED_STORES) {
    const oldest = stores.keys().next();
    if (!oldest.done) stores.delete(oldest.value);
  }
  stores.set(key, store);
  return store;
}

function snapshotDocumentMeta(
  value: unknown,
): { source?: string; type?: string; size?: number } | undefined {
  if (value === undefined) return undefined;
  if (!isPlainRecord(value)) throw invalid("RAG document metadata must be an object");
  const source = optionalString(value, "source", MAX_SHORT_TEXT_CHARS);
  const type = optionalString(value, "type", MAX_SHORT_TEXT_CHARS);
  const size = optionalFiniteNumber(value, "size");
  validateRagDocumentSize(size);
  return {
    ...(source === undefined ? {} : { source }),
    ...(type === undefined ? {} : { type }),
    ...(size === undefined ? {} : { size }),
  };
}

function snapshotRefreshOptions(
  value: unknown,
): { title?: string; source?: string; type?: string } | undefined {
  if (value === undefined) return undefined;
  if (!isPlainRecord(value)) throw invalid("RAG refresh options must be an object");
  const title = optionalString(value, "title", MAX_SHORT_TEXT_CHARS);
  const source = optionalString(value, "source", MAX_SHORT_TEXT_CHARS);
  const type = optionalString(value, "type", MAX_SHORT_TEXT_CHARS);
  return {
    ...(title === undefined ? {} : { title }),
    ...(source === undefined ? {} : { source }),
    ...(type === undefined ? {} : { type }),
  };
}

export interface SearchOptionsSnapshot {
  options: RagSearchOptions | undefined;
  /** Whether the search carried the caller's document decisions. */
  filtered: boolean;
  /** Whether the searched store held a document that was not evaluated as it is. */
  documentsChanged: () => boolean;
}

export function snapshotSearchOptions(value: unknown): SearchOptionsSnapshot {
  if (value === undefined) {
    return { options: undefined, filtered: false, documentsChanged: () => false };
  }
  if (!isPlainRecord(value)) throw invalid("RAG search options must be an object");
  const topK = optionalFiniteNumber(value, "topK");
  const threshold = optionalFiniteNumber(value, "threshold");

  let changed = false;
  let filterDocument: RagSearchOptions["filterDocument"];
  if (value.evaluatedDocuments !== undefined) {
    const entries = value.evaluatedDocuments;
    if (!Array.isArray(entries) || entries.length > MAX_EVALUATED_DOCUMENTS) {
      throw invalid("RAG search evaluatedDocuments must be a bounded list");
    }
    const evaluated = new Map<string, { fingerprint: string; admitted: boolean }>();
    for (const entry of entries) {
      if (!isPlainRecord(entry) || typeof entry.admitted !== "boolean") {
        throw invalid("RAG search evaluatedDocuments entries are invalid");
      }
      evaluated.set(requireString(entry.id, "document id", MAX_SHORT_TEXT_CHARS), {
        fingerprint: requireString(
          entry.fingerprint,
          "document fingerprint",
          MAX_DOCUMENT_FINGERPRINT_CHARS,
        ),
        admitted: entry.admitted,
      });
    }
    // A decision holds only for the metadata it was made for. A document that
    // was not evaluated, or has changed since, is left out and reported, so
    // the worker evaluates the store again.
    filterDocument = (document: RagDocumentMeta) => {
      const decision = evaluated.get(document.id);
      if (!decision || decision.fingerprint !== ragDocumentFingerprint(document)) {
        changed = true;
        return false;
      }
      return decision.admitted;
    };
  }
  return {
    options: {
      ...(topK === undefined ? {} : { topK }),
      ...(threshold === undefined ? {} : { threshold }),
      ...(filterDocument === undefined ? {} : { filterDocument }),
    },
    filtered: filterDocument !== undefined,
    documentsChanged: () => changed,
  };
}

function requireOperation(value: unknown): HostRagStoreOperation {
  for (const operation of HOST_RAG_STORE_OPERATIONS) {
    if (operation === value) return operation;
  }
  throw invalid("Unknown RAG store operation");
}

/** How a store answers a search. The cloud store handles more options than the local one. */
export type RunHostRagSearch = (
  store: RagStore,
  query: string,
  options: unknown,
) => Promise<unknown>;

async function searchLocalStore(
  store: RagStore,
  query: string,
  options: unknown,
): Promise<unknown> {
  const search = snapshotSearchOptions(options);
  const results = await store.search(query, search.options);
  return search.filtered ? { results, documentsChanged: search.documentsChanged() } : results;
}

async function runOperation(
  store: RagStore,
  operation: HostRagStoreOperation,
  args: unknown[],
  search: RunHostRagSearch,
): Promise<unknown> {
  // Text length is bounded by the store itself and by the worker protocol.
  const text = (value: unknown, name: string): string =>
    requireString(value, name, Number.MAX_SAFE_INTEGER);

  switch (operation) {
    case "ingest":
      return await store.ingest(
        requireString(args[0], "title", MAX_SHORT_TEXT_CHARS),
        text(args[1], "text"),
        snapshotDocumentMeta(args[2]),
      );
    case "refreshDocument":
      if (!store.refreshDocument) throw invalid("RAG store does not support document refresh");
      await store.refreshDocument(
        requireString(args[0], "document id", MAX_SHORT_TEXT_CHARS),
        text(args[1], "text"),
        snapshotRefreshOptions(args[2]),
      );
      return null;
    case "search":
      return await search(
        store,
        requireString(args[0], "query", Number.MAX_SAFE_INTEGER),
        args[1],
      );
    case "listDocuments":
      return await store.listDocuments();
    case "removeDocument":
      await store.removeDocument(requireString(args[0], "document id", MAX_SHORT_TEXT_CHARS));
      return null;
    case "indexContentDir":
      await store.indexContentDir();
      return null;
  }
}

/**
 * Run one store call from a project worker.
 *
 * `projectDir` is host-owned: it must come from the host's own record of the
 * request, never from the worker. Failures are returned, not thrown, so the
 * worker can rebuild the store's error. `signal` ends the call: once it
 * aborts, the operation starts no further step and persists nothing.
 */
export async function runHostRagStoreCall(
  projectDir: string,
  call: unknown,
  signal?: AbortSignal,
): Promise<HostRagStoreResult> {
  return await answerHostRagStoreCall(call, signal, {
    async resolveStore(config) {
      if (!isAbsolute(projectDir)) throw invalid("RAG store project directory is not absolute");
      if (snapshotRequested(config.requested).backend === "veryfront-cloud") {
        throw invalid(
          'RAG store backend "veryfront-cloud" is not available to a local project that runs in a worker',
        );
      }
      return await resolveStore(projectDir, snapshotConfig(config));
    },
    search: searchLocalStore,
    failureDetail: () =>
      "RAG store operation could not be completed safely. Check storage and retry.",
  });
}

/** The store one host service runs calls against. */
export interface HostRagStoreTarget {
  /** Validate the worker's configuration and return the store it names. */
  resolveStore(config: Record<string, unknown>): RagStore | Promise<RagStore>;
  search: RunHostRagSearch;
  /** What the worker is told about a failure that is not a store error. */
  failureDetail(error: unknown): string;
}

/** Validate one store call, run it, and turn a failure into an answer. */
export async function answerHostRagStoreCall(
  call: unknown,
  signal: AbortSignal | undefined,
  target: HostRagStoreTarget,
): Promise<HostRagStoreResult> {
  try {
    signal?.throwIfAborted();
    if (!isPlainRecord(call)) throw invalid("RAG store call must be an object");
    const operation = requireOperation(call.operation);
    if (!Array.isArray(call.args) || call.args.length > 3) {
      throw invalid("RAG store call arguments are invalid");
    }
    const args = call.args;
    const store = await target.resolveStore(snapshotConfigRecord(call.config));
    signal?.throwIfAborted();
    const value = await runWithRagStoreAbortSignal(
      signal,
      () => runOperation(store, operation, args, target.search),
    );
    return { ok: true, value };
  } catch (error) {
    if (signal?.aborted) {
      return {
        ok: false,
        error: { slug: RAG_STORE_UNAVAILABLE.slug, detail: "RAG store operation was cancelled." },
      };
    }
    if (isVeryfrontError(error) && FORWARDED_ERROR_SLUGS.has(error.slug)) {
      if (error.slug !== INVALID_ARGUMENT.slug) {
        serverLogger.warn("[rag-store] Store operation for a project worker failed", error);
      }
      const detail = (error.detail ?? error.message).slice(0, MAX_ERROR_DETAIL_CHARS);
      return { ok: false, error: { slug: error.slug, detail } };
    }
    serverLogger.error("[rag-store] Store operation for a project worker failed", error);
    return {
      ok: false,
      error: {
        slug: RAG_STORE_UNAVAILABLE.slug,
        detail: target.failureDetail(error),
      },
    };
  }
}

/** @internal Test hook: forget cached host stores. */
export function __resetHostRagStoresForTests(): void {
  stores.clear();
}
