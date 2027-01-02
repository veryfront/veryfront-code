/**
 * Run the local JSON RAG store on the host for code in a project worker.
 *
 * The local store persists to a file and takes a directory lock for every
 * operation, including reads. A project worker has no filesystem write
 * permission, so the store cannot run there. Inside a project worker
 * `ragStore()` returns a store whose operations are sent to the host instead.
 * The host runs them against the store file inside that request's project
 * directory and returns the result. For a project the host does not serve from
 * its own directory, the host uses that project's Veryfront Cloud store.
 *
 * Only the worker script enables the bridge. Everywhere else the store runs
 * in the current realm, and resolves its paths against the project directory
 * of the current request when the host has scoped one.
 *
 * @module embedding/host-rag-store
 */

import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import { INVALID_ARGUMENT, RAG_STORE_CORRUPT, RAG_STORE_UNAVAILABLE } from "#veryfront/errors";
import { compareStrings } from "#veryfront/utils/compare.ts";
import type {
  RagDocumentMeta,
  RagDocumentScope,
  RagRefreshOptions,
  RagSearchOptions,
  RagSearchResult,
  RagSearchResults,
  RagStore,
  RagStoreBackend,
  RagStoreConfig,
} from "./types.ts";

/** Name of the host service a project worker calls for store operations. */
export const HOST_RAG_STORE_SERVICE = "rag-store";

/** Store operations a project worker may ask its host to run. */
export const HOST_RAG_STORE_OPERATIONS = [
  "ingest",
  "refreshDocument",
  "search",
  "listDocuments",
  "removeDocument",
  "indexContentDir",
] as const;

export type HostRagStoreOperation = (typeof HOST_RAG_STORE_OPERATIONS)[number];

/**
 * What the project configured, before the worker resolved it. A worker holds no
 * cloud credential, so it cannot tell which backend and model its host will use.
 */
export interface HostRagStoreRequest {
  backend: RagStoreBackend;
  model?: string;
  cloudModel?: string;
}

/**
 * Store configuration sent with every call. Structured data only. `model` is
 * the one a local store uses; a cloud store chooses from `requested`.
 */
export type HostRagStoreConfig = Omit<RagStoreConfig, "cloudModel"> & {
  model: string;
  requested?: HostRagStoreRequest;
};

/** One store operation sent from a project worker to its host. */
export interface HostRagStoreCall {
  config: HostRagStoreConfig;
  operation: HostRagStoreOperation;
  args: unknown[];
}

/** Search options that cross the worker boundary. */
export interface HostRagSearchOptions {
  topK?: number;
  threshold?: number;
  /** Applied by the cloud store. The local store does not read it. */
  documentScope?: RagDocumentScope;
  scopeOnly?: boolean;
  /**
   * The caller's `filterDocument` decisions, evaluated in the worker against
   * one listing of the store. The host applies a decision only to a document
   * that is still exactly as it was evaluated.
   */
  evaluatedDocuments?: HostRagEvaluatedDocument[];
}

/** One `filterDocument` decision and the document metadata it was made for. */
export interface HostRagEvaluatedDocument {
  id: string;
  fingerprint: string;
  admitted: boolean;
}

/** Result of a search that carried `evaluatedDocuments`, or of any cloud search. */
export interface HostRagFilteredSearchResult {
  results: RagSearchResult[];
  /** The searched store held a document that differs from what was evaluated. */
  documentsChanged: boolean;
  /** As on {@link RagSearchResults}, which cannot carry it as structured data. */
  documentsNeedingRebuild?: number;
}

/** How often a filtered search is evaluated again when documents changed under it. */
export const MAX_FILTERED_SEARCH_ATTEMPTS = 3;

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record).sort(compareStrings).filter((key) =>
      record[key] !== undefined
    ).map((
      key,
    ) => `${JSON.stringify(key)}:${stableJson(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Text that is equal for two documents exactly when a `filterDocument`
 * predicate would see the same metadata for both.
 */
export function ragDocumentFingerprint(document: RagDocumentMeta): string {
  return stableJson(document);
}

/** Sends one store call to the host and resolves with its result. */
export type HostRagStoreBridge = (call: HostRagStoreCall) => Promise<unknown>;

let hostBridge: HostRagStoreBridge | null = null;

/** Route local store operations to the host. Only the project worker script calls this. */
export function enableHostRagStore(bridge: HostRagStoreBridge): void {
  hostBridge = bridge;
}

/** The bridge to the host, or null when the store runs in this realm. */
export function getHostRagStoreBridge(): HostRagStoreBridge | null {
  return hostBridge;
}

/** @internal Test hook: restore in-realm store execution. */
export function __disableHostRagStoreForTests(): void {
  hostBridge = null;
}

const projectDirScope = new AsyncLocalStorage<string>();

/**
 * Run `fn` with relative store paths resolved against `projectDir`.
 *
 * A server can serve several projects from one working directory. Without
 * this scope a relative `storagePath` resolves against that shared working
 * directory, so every project would read and write the same store file.
 */
export function runWithRagStoreProjectDir<T>(projectDir: string, fn: () => T): T {
  return projectDirScope.run(projectDir, fn);
}

/** As {@link runWithRagStoreProjectDir}; runs `fn` unscoped when no directory is known. */
export function runInRagStoreProjectDir<T>(projectDir: string | undefined, fn: () => T): T {
  return projectDir ? runWithRagStoreProjectDir(projectDir, fn) : fn();
}

/** Project directory of the current request, when the host scoped one. */
export function currentRagStoreProjectDir(): string | undefined {
  return projectDirScope.getStore();
}

const abortSignalScope = new AsyncLocalStorage<AbortSignal>();

/**
 * Run `fn` as store work that ends with `signal`. Once the signal aborts, the
 * local store starts no further step of the operation and persists nothing.
 */
export function runWithRagStoreAbortSignal<T>(signal: AbortSignal | undefined, fn: () => T): T {
  return signal ? abortSignalScope.run(signal, fn) : fn();
}

/** Signal that ends the current store operation, when its caller supplied one. */
export function currentRagStoreAbortSignal(): AbortSignal | undefined {
  return abortSignalScope.getStore();
}

// Knowledge also builds a local predicate for its path scope. Only that
// predicate has an equivalent server-side check for unlisted content.
type DocumentFilter = NonNullable<RagSearchOptions["filterDocument"]>;
const scopeFilters = new WeakSet<DocumentFilter>();

export function markScopeFilter(filter: DocumentFilter): void {
  scopeFilters.add(filter);
}

function toHostSearchOptions(
  options: RagSearchOptions,
  evaluatedDocuments?: HostRagEvaluatedDocument[],
): HostRagSearchOptions {
  return {
    ...(options.topK === undefined ? {} : { topK: options.topK }),
    ...(options.threshold === undefined ? {} : { threshold: options.threshold }),
    ...(options.documentScope === undefined ? {} : { documentScope: options.documentScope }),
    ...(options.filterDocument && scopeFilters.has(options.filterDocument)
      ? { scopeOnly: true }
      : {}),
    ...(evaluatedDocuments === undefined ? {} : { evaluatedDocuments }),
  };
}

function requireFilteredSearchResult(value: unknown): HostRagFilteredSearchResult {
  if (typeof value === "object" && value !== null) {
    const { results, documentsChanged, documentsNeedingRebuild } = value as Partial<
      HostRagFilteredSearchResult
    >;
    if (Array.isArray(results) && typeof documentsChanged === "boolean") {
      return {
        results,
        documentsChanged,
        ...(typeof documentsNeedingRebuild === "number" ? { documentsNeedingRebuild } : {}),
      };
    }
  }
  throw RAG_STORE_UNAVAILABLE.create({ detail: "The host returned an invalid RAG store result." });
}

function toSearchResults(outcome: HostRagFilteredSearchResult): RagSearchResults {
  const results: RagSearchResults = outcome.results;
  if (outcome.documentsNeedingRebuild !== undefined) {
    results.documentsNeedingRebuild = outcome.documentsNeedingRebuild;
  }
  return results;
}

/** Result of a search without a filter: the local store answers with the bare list. */
function readSearchResults(value: unknown): RagSearchResults {
  return Array.isArray(value) ? value : toSearchResults(requireFilteredSearchResult(value));
}

const FORWARDED_ERRORS = [INVALID_ARGUMENT, RAG_STORE_UNAVAILABLE, RAG_STORE_CORRUPT];

/** Return the host's value, or throw the store error the host reported. */
function unwrapHostRagStoreResult(result: unknown): unknown {
  if (typeof result === "object" && result !== null) {
    const envelope = result as { ok?: unknown; value?: unknown; error?: unknown };
    if (envelope.ok === true) return envelope.value;
    if (envelope.ok === false && typeof envelope.error === "object" && envelope.error !== null) {
      const { slug, detail } = envelope.error as { slug?: unknown; detail?: unknown };
      const registered = FORWARDED_ERRORS.find((error) => error.slug === slug) ??
        RAG_STORE_UNAVAILABLE;
      throw registered.create({ detail: typeof detail === "string" ? detail : undefined });
    }
  }
  throw RAG_STORE_UNAVAILABLE.create({ detail: "The host returned an invalid RAG store result." });
}

/** Create the store a project worker uses: every operation runs on the host. */
export function createHostRagStore(
  config: HostRagStoreConfig,
  bridge: HostRagStoreBridge,
): RagStore {
  const call = async (operation: HostRagStoreOperation, args: unknown[]): Promise<unknown> =>
    unwrapHostRagStoreResult(await bridge({ config, operation, args }));

  return {
    async ingest(title, text, meta) {
      return await call(
        "ingest",
        meta === undefined ? [title, text] : [title, text, meta],
      ) as string;
    },
    async refreshDocument(id: string, text: string, meta?: RagRefreshOptions) {
      await call("refreshDocument", meta === undefined ? [id, text] : [id, text, meta]);
    },
    async search(query, options) {
      if (options === undefined) {
        return readSearchResults(await call("search", [query]));
      }
      if (options.filterDocument !== undefined && typeof options.filterDocument !== "function") {
        throw INVALID_ARGUMENT.create({ detail: "filterDocument must be a function" });
      }
      const filterDocument = options.filterDocument;
      if (!filterDocument) {
        return readSearchResults(await call("search", [query, toHostSearchOptions(options)]));
      }
      // A predicate cannot cross the worker boundary. Evaluate it here against
      // one listing of the store and send each decision with the metadata it
      // was made for. The host applies a decision only to a document that
      // still has that metadata, and reports when the store held anything
      // else. Then the listing is evaluated again; results are never returned
      // for documents the predicate did not see.
      for (let attempt = 0; attempt < MAX_FILTERED_SEARCH_ATTEMPTS; attempt++) {
        const documents = await call("listDocuments", []) as RagDocumentMeta[];
        const evaluatedDocuments = documents.map((document) => {
          const fingerprint = ragDocumentFingerprint(document);
          return { id: document.id, fingerprint, admitted: Boolean(filterDocument(document)) };
        });
        const outcome = requireFilteredSearchResult(
          await call("search", [query, toHostSearchOptions(options, evaluatedDocuments)]),
        );
        if (!outcome.documentsChanged) return toSearchResults(outcome);
      }
      throw RAG_STORE_UNAVAILABLE.create({
        detail: "RAG store documents changed repeatedly during a filtered search. Retry.",
      });
    },
    async listDocuments() {
      return await call("listDocuments", []) as RagDocumentMeta[];
    },
    async removeDocument(id) {
      await call("removeDocument", [id]);
    },
    async indexContentDir() {
      await call("indexContentDir", []);
    },
  };
}
