import type { KnowledgeIngestRunResult } from "#cli/commands/knowledge/result";
import { createProjectRunInferenceEmbeddingModel } from "#veryfront/agent/runtime/project-run-inference-credential.ts";
import { getErrorMessage as errorMessage, INVALID_ARGUMENT } from "#veryfront/errors";
import { ProviderError } from "#veryfront/provider/runtime-loader/provider-http.ts";
import { runWithVeryfrontCloudContextAsync } from "#veryfront/provider/veryfront-cloud/context.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import type { HandlerContext } from "../../types.ts";
import type { ProjectRunExecuteRequest, ProjectRunExecuteResponse } from "./contract.ts";
import {
  createKnowledgeEventLogger,
  KNOWLEDGE_LOG_TRUNCATED_MESSAGE,
  type KnowledgeRuntimeProgressBridge,
} from "./event-logger.ts";
import {
  getStringArrayConfig,
  knowledgeIngestFailureMessage,
  parseCanonicalKnowledgeIndexInput,
  readCanonicalKnowledgeSelection,
  resolveKnowledgeOutputDestination,
  resolveUploadIdsToPaths,
  validateCanonicalKnowledgeChecksum,
} from "./knowledge-inputs.ts";
import { getOwnDataProperty, getStringConfig, readOwnRecordProperty } from "./own-config.ts";
import { createRuntimeApiClient } from "./runtime-api-client.ts";

const TaskError = Error;
const ReflectApply = Reflect.apply;
const FunctionPrototypeHasInstance = Function.prototype[Symbol.hasInstance];
const MAX_PROVIDER_FAILURE_CAUSE_DEPTH = 8;

/**
 * True only when the nearest provider error in the cause chain is one the
 * provider classified as transient (rate limit, overload, timeout). Policy
 * refusals, 4xx rejections and every non-provider failure stay terminal.
 * Project code shares this realm, so the checks use the captured constructors
 * and %Function.prototype%[Symbol.hasInstance], never the live global Error or
 * a replaced hasInstance, and read only own data properties. Anything that
 * throws while inspecting the error leaves it terminal.
 */
function isRetryableProviderFailure(error: unknown): boolean {
  try {
    let current = error;
    for (let depth = 0; depth < MAX_PROVIDER_FAILURE_CAUSE_DEPTH; depth++) {
      if (!ReflectApply(FunctionPrototypeHasInstance, TaskError, [current])) return false;
      if (ReflectApply(FunctionPrototypeHasInstance, ProviderError, [current])) {
        return readOwnRecordProperty(current, "retryable") === true;
      }
      current = readOwnRecordProperty(current, "cause");
    }
  } catch {
    return false;
  }
  return false;
}

export async function executeKnowledgeIngestRun(
  input: {
    request: ProjectRunExecuteRequest;
    ctx: HandlerContext;
    req: Request;
    signal: AbortSignal;
    onExecutionOwned?: () => void;
    eventToken?: string;
  },
  createKnowledgeRuntimeProgressBridge: () => KnowledgeRuntimeProgressBridge | undefined,
): Promise<ProjectRunExecuteResponse> {
  const startedAt = Date.now();
  const config = input.request.config ?? {};
  const client = createRuntimeApiClient(input.req, input.ctx, input.signal, {
    canonicalWriterAuthority: true,
    retainedWriterToken: input.eventToken,
  });
  const projectReference = input.ctx.projectSlug ?? input.request.projectId;
  const outputDir = await Deno.makeTempDir({ prefix: "veryfront-knowledge-run-" });
  const logLines: string[] = [];

  try {
    input.signal.throwIfAborted();
    const {
      buildKnowledgeIngestRunResult,
    } = await import("#cli/commands/knowledge/result");
    const {
      collectKnowledgeSources,
      ingestResolvedSources,
      resolveKnowledgeDownloadOutputDir,
      runKnowledgeParser,
    } = await import("#cli/commands/knowledge/command");
    const { downloadUploadToFile } = await import("#cli/commands/uploads/command");
    const { deleteRemoteFile, putRemoteFileFromLocal, readRemoteFileIfExists } = await import(
      "#cli/commands/files/command"
    );
    const { putBinaryKnowledgeAsset } = await import(
      "../../../../../cli/commands/knowledge/binary-assets.ts"
    );
    const { findRemoteKnowledgeIngestSource, listRemoteKnowledgeSuffixPaths } = await import(
      "../../../../../cli/commands/knowledge/command-helpers.ts"
    );
    const { indexKnowledgeDocument } = await import(
      "../../../../../cli/commands/knowledge/indexing.ts"
    );

    const { createEmbeddingFacade } = await import("#veryfront/embedding/embedding.ts");
    const { getDefaultVeryfrontCloudEmbeddingModel } = await import(
      "#veryfront/platform/cloud/resolver.ts"
    );

    const outputDestination = resolveKnowledgeOutputDestination(input.request);
    const indexCanonical: typeof indexKnowledgeDocument = (indexInput) =>
      runWithVeryfrontCloudContextAsync({
        projectSlug: projectReference,
        serviceLayer: "cloud",
      }, () => {
        const modelId = getDefaultVeryfrontCloudEmbeddingModel();
        const model = createProjectRunInferenceEmbeddingModel(modelId, {
          purpose: "knowledge-index",
        });
        if (!model) {
          throw new TaskError("Knowledge indexing requires a managed run inference credential.");
        }
        return indexKnowledgeDocument({
          ...indexInput,
          embedder: createEmbeddingFacade({}, modelId, model),
        });
      });

    // Lifecycle work indexes an admitted immutable version without publishing again.
    // The branch comes only from the signed runtime target, never the task config.
    if (getOwnDataProperty(config, "mode") === "index_existing_canonical") {
      const { path, fileId, versionId, checksum } = parseCanonicalKnowledgeIndexInput(config);
      const selected = await client.get<unknown>(
        `/projects/${encodeURIComponent(projectReference)}/files/${encodeURIComponent(path)}`,
        outputDestination ? { branch_id: outputDestination.branchId } : undefined,
        { signal: input.signal },
      );
      input.signal.throwIfAborted();
      const { content, selectedChecksum } = readCanonicalKnowledgeSelection(
        selected,
        fileId,
        versionId,
        path,
      );
      const computedChecksum = await computeHash(content);
      const legacyChecksum = validateCanonicalKnowledgeChecksum(
        checksum,
        selectedChecksum,
        computedChecksum,
      );
      const localPath = `${outputDir}/canonical.md`;
      input.signal.throwIfAborted();
      input.onExecutionOwned?.();
      await Deno.writeTextFile(localPath, content);
      input.signal.throwIfAborted();
      const receipt = await indexCanonical({
        client,
        projectSlug: projectReference,
        branch: outputDestination?.branchId ?? "main",
        published: { path, file_id: fileId, version_id: versionId, checksum: computedChecksum },
        ...(legacyChecksum ? { checksumAcknowledgement: "legacy-null" as const } : {}),
        localPath,
        signal: input.signal,
      });
      input.signal.throwIfAborted();
      return {
        success: true,
        result: { kind: "canonical_knowledge_index", mode: "index_existing_canonical", ...receipt },
        logs: null,
        duration_ms: Date.now() - startedAt,
      };
    }

    const uploadIds = getStringArrayConfig(config, ["upload_ids", "uploadIds"]);
    const paths = getStringArrayConfig(config, ["paths", "upload_paths", "uploadPaths"]);
    const uploadPaths = [
      ...paths,
      ...await resolveUploadIdsToPaths(client, projectReference, uploadIds),
    ];
    input.signal.throwIfAborted();
    const pathPrefix = getStringConfig(config, [
      "path_prefix",
      "upload_prefix",
      "pathPrefix",
      "uploadPrefix",
    ]);
    const knowledgePath = getStringConfig(config, ["knowledge_path", "knowledgePath"]) ??
      "knowledge";
    const description = getStringConfig(config, ["description"]);
    const recursive = config.recursive === undefined ? true : Boolean(config.recursive);
    const okfBundle = getOwnDataProperty(config, "okf_bundle") === true ||
      getOwnDataProperty(config, "okfBundle") === true;

    if (uploadPaths.length > 0 && pathPrefix) {
      throw INVALID_ARGUMENT.create({ detail: "Use upload paths or upload prefix, not both." });
    }

    const options = {
      projectSlug: projectReference,
      projectDir: input.ctx.projectDir,
      sources: uploadPaths,
      path: pathPrefix,
      all: pathPrefix !== undefined,
      recursive,
      outputDir,
      knowledgePath,
      description,
      slug: getStringConfig(config, ["slug"]),
      json: true,
      quiet: true,
      okfBundle,
    };
    const downloadOutputDir = resolveKnowledgeDownloadOutputDir(outputDir);
    const sourceMode = pathPrefix ? "path_prefix" : "explicit_sources";
    const collection = await collectKnowledgeSources(options, {
      client,
      projectSlug: projectReference,
      downloadUploads: async (uploadTargets) => {
        const downloads = uploadTargets.map((uploadPath) =>
          downloadUploadToFile(
            client,
            projectReference,
            uploadPath,
            downloadOutputDir,
            input.signal,
          )
        );
        try {
          return await Promise.all(downloads);
        } catch (error) {
          // A rejected download does not prove its siblings have stopped.
          // Settle every started operation before cleanup and stop acknowledgement.
          await Promise.allSettled(downloads);
          throw error;
        }
      },
      signal: input.signal,
    });
    input.signal.throwIfAborted();
    const requestedCount = collection.sources.length + collection.skipped.length;
    if (requestedCount === 0) {
      throw INVALID_ARGUMENT.create({ detail: "No supported knowledge sources were found." });
    }

    input.signal.throwIfAborted();
    input.onExecutionOwned?.();
    const progressBridge = createKnowledgeRuntimeProgressBridge();
    // Each document indexes at most once, so this counts the documents that
    // failed on a transient provider error while embedding. A source split into
    // part documents reports one failure per part that failed.
    let retryableIndexFailures = 0;
    const indexSource: typeof indexKnowledgeDocument = async (indexInput) => {
      try {
        return await indexCanonical(indexInput);
      } catch (error) {
        if (isRetryableProviderFailure(error)) retryableIndexFailures++;
        throw error;
      }
    };
    const results = await (async () => {
      try {
        return await ingestResolvedSources(collection.sources, options, {
          client,
          projectSlug: projectReference,
          outputDir,
          runParser: runKnowledgeParser,
          eventLogger: createKnowledgeEventLogger(
            logLines,
            KNOWLEDGE_LOG_TRUNCATED_MESSAGE,
            progressBridge,
          ),
          destinationBranch: outputDestination?.branchId ?? "main",
          findRemoteKnowledgeSource: (source) =>
            findRemoteKnowledgeIngestSource({
              ...source,
              client,
              projectSlug: projectReference,
              branchId: outputDestination?.branchId,
              signal: input.signal,
            }),
          listRemoteKnowledgeSuffixPaths: (stem) =>
            listRemoteKnowledgeSuffixPaths({
              client,
              projectSlug: projectReference,
              branchId: outputDestination?.branchId,
              stem,
              signal: input.signal,
            }),
          readRemoteKnowledgeFile: (remotePath) =>
            readRemoteFileIfExists(
              client,
              projectReference,
              remotePath,
              outputDestination,
              input.signal,
            ),
          // Retiring a part a shrunk source no longer needs writes through the
          // same runtime client and output destination the run published it to,
          // at the version the run confirmed the part's identity at.
          deleteRemoteKnowledgeFile: (remotePath, expected) =>
            deleteRemoteFile(client, projectReference, remotePath, outputDestination, expected),
          indexKnowledgeDocument: indexSource,
          uploadKnowledgeFile: (remotePath, localPath, metadata, storageKind, expected) =>
            storageKind === "binary"
              ? putBinaryKnowledgeAsset({
                client,
                project: projectReference,
                path: remotePath,
                localPath,
                branch: outputDestination?.branchId ?? "main",
                expected: { kind: "absent" },
                signal: input.signal,
              })
              : putRemoteFileFromLocal(
                client,
                projectReference,
                remotePath,
                localPath,
                input.signal,
                outputDestination,
                metadata,
                expected,
              ),
          signal: input.signal,
        });
      } finally {
        await progressBridge?.flush();
      }
    })();
    input.signal.throwIfAborted();
    const result = buildKnowledgeIngestRunResult({
      requestedCount,
      sourceMode,
      knowledgePath,
      ingested: results.ingested,
      skipped: collection.skipped,
      failed: results.failed,
      okfBundle: options.okfBundle,
    });
    return knowledgeIngestResponse(result, retryableIndexFailures, logLines, startedAt);
  } catch (error) {
    input.signal.throwIfAborted();
    return {
      success: false,
      error: errorMessage(error),
      logs: logLines.length > 0 ? logLines.join("\n") : null,
      duration_ms: Date.now() - startedAt,
      ...(isRetryableProviderFailure(error) ? { retryable: true as const } : {}),
    };
  } finally {
    await Deno.remove(outputDir, { recursive: true }).catch(() => undefined);
  }
}

function knowledgeIngestResponse(
  result: KnowledgeIngestRunResult,
  retryableIndexFailures: number,
  logLines: string[],
  startedAt: number,
): ProjectRunExecuteResponse {
  const failedCount = result.summary.failed_count;
  const ingestedCount = result.summary.ingested_count;
  // Retry only when every failed source failed on a transient provider error.
  // A retry finds each published document by its source and republishes it
  // against its current version, so attempts converge on one document.
  const retryable = failedCount > 0 && retryableIndexFailures === failedCount;

  return {
    success: failedCount === 0 && ingestedCount > 0,
    result,
    error: knowledgeIngestFailureMessage(result.failed, ingestedCount),
    logs: logLines.length > 0 ? logLines.join("\n") : null,
    duration_ms: Date.now() - startedAt,
    ...(retryable ? { retryable: true as const } : {}),
  };
}
