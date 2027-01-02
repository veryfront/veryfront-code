/**
 * Host side of the RAG store bridge for a project the host does not serve from
 * its own directory.
 *
 * The host runs the Veryfront Cloud store with the credential of the request,
 * which the worker never receives. A server can serve many projects, so the
 * store exists only for a request that names both its project and its token:
 * the host's own credential and project are never used for project code.
 *
 * @module embedding/host-cloud-rag-store-executor
 */

import { RAG_STORE_UNAVAILABLE } from "#veryfront/errors";
import {
  getDefaultVeryfrontCloudEmbeddingModel,
  isVeryfrontCloudEnabled,
} from "#veryfront/platform/cloud/resolver.ts";
import { isAbsolute } from "#veryfront/platform/compat/path/resolution.ts";
import { getRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";
import { runWithVeryfrontCloudContext } from "#veryfront/provider/veryfront-cloud/context.ts";
import { ProviderError } from "#veryfront/provider/runtime-loader/provider-http.ts";
import type { HostRagFilteredSearchResult } from "./host-rag-store.ts";
import {
  answerHostRagStoreCall,
  type HostRagStoreResult,
  invalid,
  isPlainRecord,
  MAX_SHORT_TEXT_CHARS,
  optionalString,
  requireString,
  snapshotConfig,
  snapshotRequested,
  snapshotSearchOptions,
} from "./host-rag-store-executor.ts";
import { AUTO_EMBEDDING_MODEL, normalizeEmbeddingModelConfig } from "./model-resolution.ts";
import type { RagDocumentMeta, RagDocumentScope, RagSearchResult, RagStore } from "./types.ts";
import {
  createVeryfrontCloudRagStore,
  isActiveDocumentPart,
  isStoreDocumentResult,
} from "./veryfront-cloud/rag-store.ts";

/** Store calls one request may make. An ingest or an index run is one call. */
export const MAX_CLOUD_RAG_STORE_CALLS_PER_REQUEST = 256;

const CLOUD_MODEL_PREFIX = "veryfront-cloud/";
const MAX_BRANCH_CHARS = 256;
const MAX_BATCH_SIZE = 1_000;
const MAX_QUERY_CHARS = 100_000;
const MAX_SCOPE_PATHS = 1_000;
/** The most matches one search asks the API for. A filter chooses among them. */
const MAX_TOP_K = 100;
const DEFAULT_TOP_K = 5;

function requireCloudModel(requested: { model?: string; cloudModel?: string }): string {
  const configured = normalizeEmbeddingModelConfig(requested.model ?? requested.cloudModel);
  const model = configured === AUTO_EMBEDDING_MODEL
    ? getDefaultVeryfrontCloudEmbeddingModel()
    : configured;
  // Any other provider would use a key of the host's own environment.
  if (!model.startsWith(CLOUD_MODEL_PREFIX)) {
    throw invalid(
      `RAG store model must start with "${CLOUD_MODEL_PREFIX}" when a hosted project runs in a worker`,
    );
  }
  return model;
}

/** The content directory selects project files by pattern, so it must name one inside the project. */
function requireContentDir(contentDir: string): string {
  if (
    contentDir.length === 0 || contentDir.includes("\0") || isAbsolute(contentDir) ||
    contentDir.split(/[\\/]/).includes("..")
  ) {
    throw invalid("RAG store contentDir must be a relative path inside the project");
  }
  return contentDir;
}

function resolveCloudStore(value: Record<string, unknown>): RagStore {
  const requested = snapshotRequested(value.requested);
  if (requested.backend === "local-json") {
    throw invalid(
      'RAG store backend "local-json" is not available to a hosted project. Use "auto" or "veryfront-cloud".',
    );
  }
  // storagePath names a local store's file. The cloud store has none.
  const { storagePath: _storagePath, ...config } = snapshotConfig(value);
  const branch = optionalString(value, "branch", MAX_BRANCH_CHARS);
  const { batchSize } = config;
  if (
    batchSize !== undefined &&
    (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE)
  ) {
    throw invalid(`RAG store batchSize must be an integer from 1 to ${MAX_BATCH_SIZE}`);
  }
  return createVeryfrontCloudRagStore({
    ...config,
    backend: "veryfront-cloud",
    model: requireCloudModel(requested),
    ...(branch === undefined ? {} : { branch }),
    ...(config.contentDir === undefined
      ? {}
      : { contentDir: requireContentDir(config.contentDir) }),
  });
}

function requirePaths(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.length > MAX_SCOPE_PATHS) {
    throw invalid(`RAG search documentScope.${name} must be a bounded list of paths`);
  }
  return value.map((path) =>
    requireString(path, `documentScope.${name} entry`, MAX_SHORT_TEXT_CHARS)
  );
}

function snapshotDocumentScope(value: unknown): RagDocumentScope | undefined {
  if (value === undefined) return undefined;
  if (
    !isPlainRecord(value) || value.version !== 1 || value.path_flavor !== "posix" ||
    typeof value.include_all !== "boolean"
  ) {
    throw invalid("RAG search documentScope is invalid");
  }
  const projectDir = optionalString(value, "project_dir", MAX_SHORT_TEXT_CHARS);
  const resolvedProjectDir = optionalString(value, "resolved_project_dir", MAX_SHORT_TEXT_CHARS);
  return {
    version: 1,
    path_flavor: "posix",
    include_all: value.include_all,
    includes: requirePaths(value.includes, "includes"),
    excludes: requirePaths(value.excludes, "excludes"),
    content_dir: requireString(value.content_dir, "content_dir", MAX_SHORT_TEXT_CHARS),
    resolved_content_dir: requireString(
      value.resolved_content_dir,
      "resolved_content_dir",
      MAX_SHORT_TEXT_CHARS,
    ),
    ...(projectDir === undefined ? {} : { project_dir: projectDir }),
    ...(resolvedProjectDir === undefined ? {} : { resolved_project_dir: resolvedProjectDir }),
  };
}

/** Whether a match was indexed from the document as it is listed now. */
function isCurrentText(result: RagSearchResult, document: RagDocumentMeta): boolean {
  return isActiveDocumentPart(result, document) &&
    result.title.trim() === document.title.trim() &&
    result.source === (document.source ?? "") && result.type === (document.type ?? "");
}

/**
 * Keep the matches the worker's filter admitted. A decision holds only for the
 * metadata it was made for, so it is checked against a listing that is read
 * after the search. A matched document that was added or changed since is
 * reported, and the worker evaluates its filter again.
 *
 * Text the listing does not vouch for is left out without a report, because it
 * can stay for long: text of a removed or unfinished document, or of another
 * version of a listed one. Content that is no store document is not listed, so
 * the filter never saw it. Keep it only if the API checked the entire predicate.
 */
async function applyDocumentDecisions(
  store: RagStore,
  found: RagSearchResult[],
  decide: (document: RagDocumentMeta) => boolean,
  scopeOnly: boolean,
): Promise<RagSearchResult[]> {
  if (!found.some(isStoreDocumentResult)) return scopeOnly ? found : [];
  const current = new Map(
    (await store.listDocuments()).map((document) => [document.id, document]),
  );
  return found.filter((result) => {
    if (!isStoreDocumentResult(result)) return scopeOnly;
    const document = current.get(result.documentId);
    // Decide first: it also reports a document that was added or changed.
    return document !== undefined && decide(document) && isCurrentText(result, document);
  });
}

/**
 * Search the cloud store. It cannot run a document filter before it ranks, so
 * the filter chooses among the best matches afterwards.
 */
async function searchCloudStore(
  store: RagStore,
  query: string,
  value: unknown,
): Promise<HostRagFilteredSearchResult> {
  requireString(query, "query", MAX_QUERY_CHARS);
  const { options, documentsChanged } = snapshotSearchOptions(value);
  const filterDocument = options?.filterDocument;
  const documentScope = isPlainRecord(value)
    ? snapshotDocumentScope(value.documentScope)
    : undefined;
  const topK = options?.topK ?? DEFAULT_TOP_K;
  const found = await store.search(query, {
    topK: filterDocument ? MAX_TOP_K : topK,
    ...(options?.threshold === undefined ? {} : { threshold: options.threshold }),
    ...(documentScope === undefined ? {} : { documentScope }),
  });
  const scopeOnly = documentScope !== undefined && isPlainRecord(value) && value.scopeOnly === true;
  const results = filterDocument
    ? (await applyDocumentDecisions(store, found, filterDocument, scopeOnly))
      .slice(0, topK)
    : [...found];
  return {
    results,
    documentsChanged: documentsChanged(),
    ...(found.documentsNeedingRebuild === undefined
      ? {}
      : { documentsNeedingRebuild: found.documentsNeedingRebuild }),
  };
}

function describeCloudFailure(error: unknown): string {
  if (error instanceof ProviderError && (error.status === 401 || error.status === 403)) {
    return `Veryfront Cloud refused to compute embeddings for this request (${error.status}). ` +
      "The credential of the request may not use AI models of the project.";
  }
  return "Veryfront Cloud RAG store operation could not be completed. Retry.";
}

/**
 * Create the store service of one request. Call it, and run the returned
 * function, in the request's async context.
 */
export function createHostCloudRagStoreRunner(): (
  call: unknown,
  signal?: AbortSignal,
) => Promise<HostRagStoreResult> {
  let calls = 0;
  return (call, signal) =>
    // A cloud context scoped by the host names a credential and an endpoint of
    // the host's choice. Only the request's own identity may be used here.
    runWithVeryfrontCloudContext({}, () =>
      answerHostRagStoreCall(call, signal, {
        resolveStore(config) {
          calls++;
          if (calls > MAX_CLOUD_RAG_STORE_CALLS_PER_REQUEST) {
            throw RAG_STORE_UNAVAILABLE.create({
              detail:
                `One request may make at most ${MAX_CLOUD_RAG_STORE_CALLS_PER_REQUEST} RAG store calls.`,
            });
          }
          const context = getRuntimeRequestContext();
          if (!context?.token?.trim() || !context.projectSlug?.trim()) {
            throw RAG_STORE_UNAVAILABLE.create({
              detail:
                "The RAG store of a hosted project needs a request that identifies the project.",
            });
          }
          if (!isVeryfrontCloudEnabled()) {
            throw RAG_STORE_UNAVAILABLE.create({
              detail: "Veryfront Cloud is turned off on this server.",
            });
          }
          return resolveCloudStore(config);
        },
        search: searchCloudStore,
        failureDetail: describeCloudFailure,
      }));
}
