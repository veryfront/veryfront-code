/**
 * Run the local JSON RAG store on the host for code in a project worker.
 *
 * The local store persists to a file and takes a directory lock for every
 * operation, including reads. A project worker has no filesystem write
 * permission, so the store cannot run there. Inside a project worker
 * `ragStore()` returns a store whose operations are sent to the host instead.
 * The host runs them against the store file inside that request's project
 * directory and returns the result.
 *
 * Only the worker script enables the bridge. Everywhere else the store runs
 * in the current realm, and resolves its paths against the project directory
 * of the current request when the host has scoped one.
 *
 * @module embedding/host-rag-store
 */

import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import { INVALID_ARGUMENT, RAG_STORE_CORRUPT, RAG_STORE_UNAVAILABLE } from "#veryfront/errors";
import type {
  RagDocumentMeta,
  RagRefreshOptions,
  RagSearchOptions,
  RagSearchResult,
  RagStore,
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

/** Resolved store configuration sent with every call. Structured data only. */
export type HostRagStoreConfig = Omit<RagStoreConfig, "cloudModel"> & { model: string };

/** One store operation sent from a project worker to its host. */
export interface HostRagStoreCall {
  config: HostRagStoreConfig;
  operation: HostRagStoreOperation;
  args: unknown[];
}

/**
 * Search options that cross the worker boundary. `documentScope` is for the
 * hosted backend; the local store does not read it, so it is not sent.
 */
export interface HostRagSearchOptions {
  topK?: number;
  threshold?: number;
  /** Ids admitted by the caller's `filterDocument`, evaluated in the worker. */
  allowedDocumentIds?: string[];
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

/** Project directory of the current request, when the host scoped one. */
export function currentRagStoreProjectDir(): string | undefined {
  return projectDirScope.getStore();
}

function toHostSearchOptions(
  options: RagSearchOptions,
  allowedDocumentIds: string[] | undefined,
): HostRagSearchOptions {
  return {
    ...(options.topK === undefined ? {} : { topK: options.topK }),
    ...(options.threshold === undefined ? {} : { threshold: options.threshold }),
    ...(allowedDocumentIds === undefined ? {} : { allowedDocumentIds }),
  };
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
        return await call("search", [query]) as RagSearchResult[];
      }
      if (options.filterDocument !== undefined && typeof options.filterDocument !== "function") {
        throw INVALID_ARGUMENT.create({ detail: "filterDocument must be a function" });
      }
      // A predicate cannot cross the worker boundary. Evaluate it here against
      // the stored documents and send the admitted ids, so the host still
      // filters before ranking.
      let allowedDocumentIds: string[] | undefined;
      if (options.filterDocument) {
        const documents = await call("listDocuments", []) as RagDocumentMeta[];
        allowedDocumentIds = documents.filter(options.filterDocument).map((document) =>
          document.id
        );
      }
      return await call("search", [
        query,
        toHostSearchOptions(options, allowedDocumentIds),
      ]) as RagSearchResult[];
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
