import { runWithVeryfrontCloudContextAsync } from "veryfront/internal/provider/veryfront-cloud/cli-context";
import { defineSchema, lazySchema } from "veryfront/schemas";
import type { InferSchema } from "veryfront/extensions/schema";
type SafeParseResult<T> = { success: true; data: T } | {
  success: false;
  error: Error & { issues: unknown[] };
};
import { createFileSystem, getEnv } from "veryfront/internal/platform";
import {
  basename,
  dirname,
  extname,
  join,
  normalize,
  resolve,
} from "veryfront/internal/platform/path";
import { withSpan } from "veryfront/internal/observability/otlp-setup";
import { getErrorMessage } from "veryfront/errors";
import { exitProcessAfterOutput } from "#cli/utils";
import { parseArgsOrThrow } from "#cli/shared/args";
import {
  type ApiClient,
  createApiClient,
  resolveLinkedProjectConfigWithAuth,
} from "#cli/shared/config";
import type { ParsedArgs } from "#cli/shared/types";
import { getBooleanArg, getStringArg } from "../../shared/parsed-args.ts";
import {
  downloadUploadToFile,
  listAllUploads,
  type UploadItem,
  uploadLocalFileToUploads,
} from "../uploads/command.ts";
import { putBinaryKnowledgeAsset } from "./binary-assets.ts";
import {
  deleteRemoteFile,
  type PublishedFileReceipt,
  putRemoteFileFromLocal,
  readRemoteFileIfExists,
  type RemoteFileWriteExpectation,
} from "../files/command.ts";
import * as commandHelpers from "./command-helpers.ts";
import {
  computeHash,
  createRunUserLogger,
  type Logger,
  serverLogger,
} from "veryfront/internal/utils";
import { isMissingKnowledgeOutput } from "./output-publication.ts";
import type { DocumentExtractionProgressEvent } from "veryfront/internal/extensions/compat";
import { writeRunResultIfConfigured } from "../../utils/write-run-result.ts";
import { reportKnowledgeIngestRunResult } from "./run-report.ts";
import { inspectOkfDocument } from "veryfront/knowledge";
import {
  type CanonicalKnowledgeIndexReceipt,
  indexKnowledgeDocument,
  type IndexKnowledgeDocumentInput,
  MAX_INDEX_CHUNKS,
  PLATFORM_INDEX_WAIT,
} from "./indexing.ts";
import {
  buildPartResource,
  buildPartSlug,
  type KnowledgeSourcePart,
  planKnowledgeSourceParts,
} from "./source-parts.ts";
import {
  guardQueuedPart,
  type ObsoleteKnowledgePart,
  readPublishedKnowledgeResource,
  retireObsoleteKnowledgeParts,
} from "./retire-parts.ts";
import { classifyKnowledgeDirectoryPath, classifyKnowledgeSourcePath } from "./source-policy.ts";
import {
  isOkfTextCompanion,
  KnowledgeAllocationSession,
  type KnowledgeParserResult,
  runKnowledgeParser,
  validateOkfTextCompanionBytes,
  writeExactKnowledgeOutput,
} from "./parser.ts";
import {
  buildKnowledgeIngestRunResult,
  type KnowledgeIngestFailedFileResult,
  type KnowledgeIngestFailureReason,
  type KnowledgeIngestFileResult,
  type KnowledgeIngestSkippedFileResult,
} from "./result.ts";
type KnowledgeSource =
  | { kind: "local"; input: string; localPath: string }
  | { kind: "upload"; input: string; uploadPath: string; localPath: string };

export interface KnowledgeSourceCollection {
  sources: KnowledgeSource[];
  skipped: KnowledgeIngestSkippedFileResult[];
}

type DownloadResult = { uploadPath: string; localPath: string; bytes?: number };

const knowledgeRunLogger = serverLogger.component("knowledge-ingest");

const getKnowledgeIngestArgsSchema = defineSchema((v) =>
  v.object({
    projectSlug: v.string().optional(),
    projectDir: v.string().optional(),
    sources: v.array(v.string()).default([]),
    path: v.string().optional(),
    all: v.boolean().default(false),
    recursive: v.boolean().default(false),
    branch: v.string().min(1).optional(),
    outputDir: v.string().optional(),
    knowledgePath: v.string().default("knowledge"),
    description: v.string().optional(),
    slug: v.string().optional(),
    json: v.boolean().default(false),
    quiet: v.boolean().default(false),
    okfBundle: v.boolean().default(false),
    uploadOriginal: v.boolean().default(true),
  }).superRefine((value, ctx) => {
    const hasExplicitSources = value.sources.length > 0;
    const hasPath = typeof value.path === "string" && value.path.length > 0;

    if (hasExplicitSources && (hasPath || value.all)) {
      ctx.addIssue({
        code: "custom",
        message: "Use either explicit source paths or --path with --all, not both.",
      });
    }

    if (!hasExplicitSources && !hasPath && !value.all) {
      ctx.addIssue({
        code: "custom",
        message: "Provide one or more source paths or use --path with --all.",
      });
    }

    if (hasPath && !value.all) {
      ctx.addIssue({
        code: "custom",
        message: "--path requires --all.",
      });
    }

    if (!hasPath && value.all) {
      ctx.addIssue({
        code: "custom",
        message: "--all requires --path.",
      });
    }

    if (value.slug && value.sources.length !== 1) {
      ctx.addIssue({
        code: "custom",
        message: "--slug can only be used with a single explicit source.",
      });
    }

    if (value.okfBundle && (!hasPath || !value.all || hasExplicitSources)) {
      ctx.addIssue({
        code: "custom",
        message:
          "--okf-bundle requires --path <bundle-root> --all and does not accept explicit sources.",
      });
    }
  })
);

const KnowledgeIngestArgsSchema = lazySchema(getKnowledgeIngestArgsSchema);

export type KnowledgeIngestOptions = InferSchema<ReturnType<typeof getKnowledgeIngestArgsSchema>>;

export type KnowledgeIngestExecutionOptions =
  & Omit<KnowledgeIngestOptions, "okfBundle" | "uploadOriginal">
  & {
    okfBundle?: boolean;
    /** Upload each local original to project uploads and record that path as `resource`. Default true. */
    uploadOriginal?: boolean;
  };

/**
 * Where a local original is stored in project uploads. The folder is a digest of the
 * absolute path (the source key), so two sources never share an upload, and a
 * re-ingest of the same file replaces only its own original.
 */
export async function buildOriginalUploadPath(source: { localPath: string }): Promise<string> {
  const absolutePath = resolve(source.localPath);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(absolutePath));
  const folder = Array.from(
    new Uint8Array(digest).slice(0, 8),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  return `uploads/knowledge-originals/${folder}/${basename(absolutePath)}`;
}

function createKnowledgeIngestEventLogger(): Logger | null {
  const projectId = getEnv("TENANT_PROJECT_ID");
  const runExecutionId = getEnv("RUN_EXECUTION_ID");

  if (!projectId || !runExecutionId) {
    return null;
  }

  return createRunUserLogger(knowledgeRunLogger, {
    projectId,
    runExecutionId: runExecutionId,
    batchId: getEnv("RUN_BATCH_ID") ?? undefined,
    runTarget: getEnv("RUN_TARGET") ?? undefined,
    task: "knowledge-ingest",
  });
}

function buildKnowledgeSourceName(source: KnowledgeSource): string {
  return basename(source.kind === "upload" ? source.uploadPath : source.localPath);
}

function classifyKnowledgeSourceType(sourceName: string): string {
  const extension = extname(sourceName).toLowerCase();
  switch (extension) {
    case ".pdf":
      return "pdf";
    case ".ppt":
    case ".pptx":
      return "pptx";
    case ".doc":
    case ".docx":
      return "docx";
    case ".md":
    case ".mdx":
      return "markdown";
    case ".json":
      return "json";
    case ".txt":
      return "text";
    case ".html":
    case ".htm":
      return "html";
    case ".csv":
      return "csv";
    default:
      return "unknown";
  }
}

function buildExtractionProgressPhase(event: DocumentExtractionProgressEvent): string {
  if (event.unit === "page") return "pdf_page_completed";
  if (event.unit === "slide") return "ppt_slide_completed";
  return "document_file_completed";
}

function buildExtractionProgressMetadata(
  sourceName: string,
  event: DocumentExtractionProgressEvent,
  sourceOrdinal: number,
  sourceCount: number,
): Record<string, unknown> {
  const total = event.total ?? event.current;
  const metadata: Record<string, unknown> = {
    phase: buildExtractionProgressPhase(event),
    progress_unit: event.unit,
    progress_current: event.current,
    progress_total: total,
    source_ordinal: sourceOrdinal,
    source_count: sourceCount,
    source_type: classifyKnowledgeSourceType(sourceName),
    source_name: sourceName,
  };

  if (event.unit === "page") {
    metadata.page_current = event.current;
    metadata.page_total = total;
  } else if (event.unit === "slide") {
    metadata.slide_current = event.current;
    metadata.slide_total = total;
  }
  if (event.characters !== undefined) {
    metadata.characters = event.characters;
  }

  return metadata;
}

function showKnowledgeUsage(): void {
  console.log(`
Veryfront Knowledge

Usage:
  veryfront knowledge ingest <source...> [options]
  veryfront knowledge ingest --path <prefix-or-dir> --all [options]
  veryfront knowledge ingest --path <bundle-root> --all --okf-bundle [options]

Subcommands:
  ingest   Orchestrate upload resolution, parsing, and knowledge file writes
`);
}

function getOptionalExplicitStringArg(args: ParsedArgs, ...keys: string[]): unknown {
  for (const key of keys) {
    const value = args[key];
    if (value !== undefined) return value;
  }
  return undefined;
}

export function parseKnowledgeIngestArgs(
  args: ParsedArgs,
): SafeParseResult<KnowledgeIngestOptions> {
  return KnowledgeIngestArgsSchema.safeParse({
    projectSlug: getStringArg(args, "project", "p", "project-slug"),
    projectDir: getStringArg(args, "project-dir", "dir", "d"),
    sources: args._.slice(2).filter((value): value is string => typeof value === "string"),
    path: getStringArg(args, "path"),
    all: getBooleanArg(args, "all"),
    recursive: getBooleanArg(args, "recursive"),
    branch: getOptionalExplicitStringArg(args, "branch", "b"),
    outputDir: getStringArg(args, "output-dir"),
    knowledgePath: getStringArg(args, "knowledge-path") ?? "knowledge",
    description: getStringArg(args, "description", "desc"),
    slug: getStringArg(args, "slug"),
    json: getBooleanArg(args, "json", "j"),
    quiet: getBooleanArg(args, "quiet", "q"),
    okfBundle: getBooleanArg(args, "okf-bundle"),
    uploadOriginal: !getBooleanArg(args, "no-upload-original"),
  }) as SafeParseResult<KnowledgeIngestOptions>;
}

function defaultOutputRoot(): Promise<string> {
  return Deno.makeTempDir({ prefix: "veryfront-knowledge-" });
}

function classifySourceOrSkip(input: {
  source: string;
  localSourcePath?: string | null;
  okfBundle?: boolean;
}): KnowledgeIngestSkippedFileResult | null {
  const decision = input.okfBundle
    ? classifyKnowledgeDirectoryPath(input.source, true)
    : classifyKnowledgeSourcePath(input.source);
  if (decision.kind === "ingest") {
    return null;
  }

  return {
    source: input.source,
    localSourcePath: input.localSourcePath ?? null,
    message: decision.message,
    reason: decision.reason,
  };
}

export const normalizeKnowledgeInputPath = commandHelpers.normalizeKnowledgeInputPath;
export const normalizeProjectUploadPath = commandHelpers.normalizeProjectUploadPath;
export const formatKnowledgeUploadSource = commandHelpers.formatKnowledgeUploadSource;
export const isLikelyLocalPath = commandHelpers.isLikelyLocalPath;
export const stripChatUploadPrefix = commandHelpers.stripChatUploadPrefix;
export const resolveKnowledgeDownloadOutputDir = commandHelpers.resolveKnowledgeDownloadOutputDir;
export const buildKnowledgeResource = commandHelpers.buildKnowledgeResource;
export const deriveKnowledgeRemotePath = commandHelpers.deriveKnowledgeRemotePath;
export const deriveOkfBundleRelativePath = commandHelpers.deriveOkfBundleRelativePath;
export const createKnowledgeIngestResult = commandHelpers.createKnowledgeIngestResult;
export {
  type KnowledgeParserInput,
  type KnowledgeParserResult,
  runKnowledgeParser,
  runKnowledgeParsers,
} from "./parser.ts";

function resolveExplicitUploadPath(inputPath: string): string {
  return commandHelpers.resolveExplicitUploadPath(inputPath);
}

function isProjectUploadReference(value: string): boolean {
  return commandHelpers.isProjectUploadReference(value);
}

function createFailedKnowledgeSource(input: {
  source: string;
  localSourcePath: string;
  message: string;
  reason: KnowledgeIngestFailedFileResult["reason"];
}): KnowledgeIngestFailedFileResult {
  return commandHelpers.createFailedKnowledgeSource(input);
}

async function collectLocalFiles(
  root: string,
  recursive: boolean,
  okfBundle = false,
): Promise<KnowledgeSourceCollection> {
  return commandHelpers.collectLocalFiles(root, recursive, okfBundle);
}

function classifyListedUploadsForKnowledge(uploads: UploadItem[], okfBundle = false): {
  skipped: KnowledgeIngestSkippedFileResult[];
  uploadTargets: string[];
} {
  const skipped: KnowledgeIngestSkippedFileResult[] = [];
  const uploadTargets: string[] = [];

  for (const item of uploads) {
    if (item.type === "folder") {
      continue;
    }

    const source = formatKnowledgeUploadSource(item.path);
    const skippedUpload = classifySourceOrSkip({ source, okfBundle });
    if (skippedUpload == null) {
      uploadTargets.push(item.path);
      continue;
    }

    skipped.push(skippedUpload);
  }

  return { skipped, uploadTargets };
}

const OKF_COMPANION_REFERENCE_KEYS = new Set([
  "attester",
  "computation",
  "executor",
  "resource",
  "sources",
]);
const OKF_COMPANION_PATH_KEYS = new Set(["path", "resource"]);
function okfBundleSkipMessage(): string {
  return "OKF bundle mode preserves Markdown documents and referenced text and binary companions; unreferenced generated artifacts are skipped.";
}

function isMarkdownPath(path: string): boolean {
  return extname(path).toLowerCase() === ".md";
}

function looksLikeExternalReference(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("#");
}

function resolveOkfCompanionReferenceCandidates(documentPath: string, reference: string): string[] {
  const trimmed = reference.trim();
  if (!trimmed || looksLikeExternalReference(trimmed)) return [];

  const [withoutHash] = trimmed.split("#", 1);
  const [withoutQuery] = (withoutHash ?? "").split("?", 1);
  const path = withoutQuery?.trim();
  if (!path) return [];

  const documentDir = dirname(documentPath).replaceAll("\\", "/");
  // Prefer OKF document-relative references, then fall back to bundle-root paths
  // for legacy fixtures that used root paths without a leading slash.
  const rawPaths = path.startsWith("/")
    ? [path.replace(/^\/+/, "")]
    : documentDir === "."
    ? [path]
    : [join(documentDir, path), path];
  const candidates: string[] = [];
  for (const rawPath of rawPaths) {
    const normalized = normalize(rawPath).replaceAll("\\", "/").replace(/^\/+/, "");
    if (
      !normalized || normalized === "." || normalized === ".." || normalized.startsWith("../") ||
      normalized.split("/").includes("..")
    ) {
      continue;
    }
    const candidate = commandHelpers.normalizeKnowledgeRelativePath(
      normalized,
      "OKF companion relative path",
    );
    if (!candidates.includes(candidate)) candidates.push(candidate);
  }
  return candidates;
}

function collectCompanionReferencesFromValue(input: {
  documentPath: string;
  value: unknown;
  key?: string;
  insideCompanionField: boolean;
  referencedPaths: Set<string>;
  availablePaths: Set<string>;
}): void {
  const insideCompanionField = input.insideCompanionField ||
    (input.key !== undefined && OKF_COMPANION_REFERENCE_KEYS.has(input.key));
  if (typeof input.value === "string") {
    if (insideCompanionField) {
      const candidates = resolveOkfCompanionReferenceCandidates(input.documentPath, input.value);
      const existingCandidate = candidates.find((candidate) => input.availablePaths.has(candidate));
      const referencedPath = existingCandidate ?? candidates[0];
      if (referencedPath !== undefined) input.referencedPaths.add(referencedPath);
    }
    return;
  }
  if (Array.isArray(input.value)) {
    for (const item of input.value) {
      collectCompanionReferencesFromValue({
        documentPath: input.documentPath,
        value: item,
        insideCompanionField,
        referencedPaths: input.referencedPaths,
        availablePaths: input.availablePaths,
      });
    }
    return;
  }
  if (input.value == null || typeof input.value !== "object") return;
  for (const [key, value] of Object.entries(input.value)) {
    collectCompanionReferencesFromValue({
      documentPath: input.documentPath,
      value,
      key,
      insideCompanionField: insideCompanionField && OKF_COMPANION_PATH_KEYS.has(key),
      referencedPaths: input.referencedPaths,
      availablePaths: input.availablePaths,
    });
  }
}

async function collectReferencedOkfCompanionPaths(
  sources: KnowledgeSource[],
  bundleRoot: string,
  availableRelativePaths?: Iterable<string>,
): Promise<Set<string>> {
  const referencedPaths = new Set<string>();
  const availablePaths = new Set(availableRelativePaths ?? []);
  for (const source of sources) {
    availablePaths.add(commandHelpers.deriveOkfBundleRelativePath(source, bundleRoot));
  }
  for (const source of sources) {
    const relativePath = commandHelpers.deriveOkfBundleRelativePath(source, bundleRoot);
    if (!isMarkdownPath(relativePath)) continue;
    let markdown: string;
    try {
      markdown = await Deno.readTextFile(source.localPath);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) continue;
      throw error;
    }
    const inspected = inspectOkfDocument(relativePath, markdown.replace(/^\uFEFF/, ""));
    collectCompanionReferencesFromValue({
      documentPath: relativePath,
      value: inspected.metadata,
      insideCompanionField: false,
      referencedPaths,
      availablePaths,
    });
  }
  return referencedPaths;
}

async function downloadOkfBundleUploads(input: {
  uploadTargets: string[];
  bundleRoot: string;
  skipped: KnowledgeIngestSkippedFileResult[];
  downloadUploads: (uploadPaths: string[]) => Promise<DownloadResult[]>;
}): Promise<DownloadResult[]> {
  const markdownTargets: string[] = [];
  const companionCandidates: string[] = [];
  for (const uploadPath of input.uploadTargets) {
    if (isMarkdownPath(uploadPath)) {
      markdownTargets.push(uploadPath);
    } else {
      companionCandidates.push(uploadPath);
    }
  }

  const markdownDownloads = markdownTargets.length > 0
    ? await input.downloadUploads(markdownTargets)
    : [];
  const markdownSources = markdownDownloads.map((download) => ({
    kind: "upload" as const,
    input: input.bundleRoot,
    uploadPath: download.uploadPath,
    localPath: download.localPath,
  }));
  const referencedPaths = await collectReferencedOkfCompanionPaths(
    markdownSources,
    input.bundleRoot,
    input.uploadTargets.map((uploadPath) =>
      commandHelpers.deriveOkfBundleRelativePath(
        { kind: "upload", input: input.bundleRoot, uploadPath, localPath: uploadPath },
        input.bundleRoot,
      )
    ),
  );
  const referencedCompanionTargets: string[] = [];
  for (const uploadPath of companionCandidates) {
    const relativePath = commandHelpers.deriveOkfBundleRelativePath(
      { kind: "upload", input: input.bundleRoot, uploadPath, localPath: uploadPath },
      input.bundleRoot,
    );
    if (referencedPaths.has(relativePath)) {
      referencedCompanionTargets.push(uploadPath);
      continue;
    }
    input.skipped.push(commandHelpers.createSkippedKnowledgeSource({
      source: formatKnowledgeUploadSource(uploadPath),
      reason: "unsupported_file_type",
      message: okfBundleSkipMessage(),
    }));
  }

  const companionDownloads = referencedCompanionTargets.length > 0
    ? await input.downloadUploads(referencedCompanionTargets)
    : [];
  return [...markdownDownloads, ...companionDownloads];
}

function buildSourceReference(source: KnowledgeSource): string {
  return commandHelpers.buildSourceReference(source);
}

function validateOkfBundleOptions(
  options: Pick<KnowledgeIngestExecutionOptions, "sources" | "path" | "all" | "okfBundle">,
): void {
  if (!options.okfBundle) return;
  if (options.sources.length > 0 || !options.path || !options.all) {
    throw new Error(
      "--okf-bundle requires --path <bundle-root> --all and does not accept explicit sources.",
    );
  }
}

function isMarkdownKnowledgeSource(source: KnowledgeSource): boolean {
  const path = source.kind === "upload" ? source.uploadPath : source.localPath;
  return isMarkdownPath(path);
}

async function filterOkfBundleCollection(
  collection: KnowledgeSourceCollection,
  okfBundle: boolean | undefined,
  bundleRoot?: string,
): Promise<KnowledgeSourceCollection> {
  if (!okfBundle) return collection;
  if (!bundleRoot) {
    throw new Error("OKF bundle mode requires an explicit bundle root.");
  }
  const referencedPaths = await collectReferencedOkfCompanionPaths(collection.sources, bundleRoot);
  const filtered: KnowledgeSourceCollection = { sources: [], skipped: [...collection.skipped] };
  for (const source of collection.sources) {
    const relativePath = commandHelpers.deriveOkfBundleRelativePath(source, bundleRoot);
    if (
      isMarkdownKnowledgeSource(source) ||
      referencedPaths.has(relativePath)
    ) {
      filtered.sources.push(source);
      continue;
    }
    filtered.skipped.push(commandHelpers.createSkippedKnowledgeSource({
      source: buildSourceReference(source),
      localSourcePath: source.localPath,
      reason: "unsupported_file_type",
      message: okfBundleSkipMessage(),
    }));
  }
  return filtered;
}

function deriveOkfBundleRemotePath(relativePath: string, knowledgePath: string): string {
  const prefix = normalizeKnowledgeInputPath(knowledgePath);
  const normalizedRelative = commandHelpers.normalizeKnowledgeRelativePath(
    relativePath,
    "OKF bundle relative path",
  );
  return `${prefix}/${normalizedRelative}`.replaceAll("\\", "/");
}

function buildOkfBundleUploadMetadata(knowledgePath: string): Record<string, unknown> {
  return {
    _veryfront: {
      okf: {
        bundle_root_path: normalizeKnowledgeInputPath(knowledgePath),
      },
    },
  };
}

function buildOkfBundleRelativePaths(
  sources: KnowledgeSource[],
  options: KnowledgeIngestExecutionOptions,
): Map<KnowledgeSource, string> {
  if (!options.okfBundle) return new Map();
  if (!options.path) {
    throw new Error("OKF bundle mode requires an explicit bundle root.");
  }
  const relativePaths = new Map<KnowledgeSource, string>();
  const remotePaths = new Map<string, string>();
  for (const source of sources) {
    const relativePath = commandHelpers.deriveOkfBundleRelativePath(source, options.path);
    const remotePath = deriveOkfBundleRemotePath(relativePath, options.knowledgePath);
    const previous = remotePaths.get(remotePath);
    if (previous !== undefined) {
      throw new Error(
        `OKF bundle output path collision: ${previous} and ${buildSourceReference(source)}`,
      );
    }
    remotePaths.set(remotePath, buildSourceReference(source));
    relativePaths.set(source, relativePath);
  }
  return relativePaths;
}

export async function collectKnowledgeSources(
  options: Pick<
    KnowledgeIngestExecutionOptions,
    "sources" | "path" | "all" | "recursive" | "okfBundle"
  >,
  deps: {
    client: ApiClient;
    projectSlug: string;
    downloadUploads: (uploadPaths: string[]) => Promise<DownloadResult[]>;
    signal?: AbortSignal;
  },
): Promise<KnowledgeSourceCollection> {
  validateOkfBundleOptions(options);
  const fs = createFileSystem();
  deps.signal?.throwIfAborted();

  if (options.sources.length > 0) {
    const explicitSources: Array<
      | { kind: "local"; collection: KnowledgeSourceCollection }
      | { kind: "upload"; input: string; uploadPath: string }
    > = [];
    const uploadTargets: string[] = [];
    const skipped: KnowledgeIngestSkippedFileResult[] = [];

    for (const input of options.sources) {
      if (!isProjectUploadReference(input) && await fs.exists(input)) {
        const collection = await collectLocalFiles(input, options.recursive);
        explicitSources.push({
          kind: "local",
          collection,
        });
        continue;
      }

      if (isLikelyLocalPath(input)) {
        throw new Error(`Local file not found: ${input}`);
      }

      const uploadPath = resolveExplicitUploadPath(input);
      const skippedUpload = classifySourceOrSkip({
        source: formatKnowledgeUploadSource(uploadPath),
      });
      if (skippedUpload != null) {
        skipped.push(skippedUpload);
        continue;
      }

      explicitSources.push({ kind: "upload", input, uploadPath });
      uploadTargets.push(uploadPath);
    }

    const downloads = uploadTargets.length > 0 ? await deps.downloadUploads(uploadTargets) : [];
    deps.signal?.throwIfAborted();
    const downloadsByPath = new Map<string, DownloadResult[]>();

    for (const download of downloads) {
      const existing = downloadsByPath.get(download.uploadPath) ?? [];
      existing.push(download);
      downloadsByPath.set(download.uploadPath, existing);
    }

    const resolvedSources: KnowledgeSource[] = [];
    for (const source of explicitSources) {
      if (source.kind === "local") {
        for (const localSource of source.collection.sources) {
          resolvedSources.push({
            kind: "local",
            input: localSource.input,
            localPath: localSource.localPath,
          });
        }
        skipped.push(...source.collection.skipped);
        continue;
      }

      const matchingDownloads = downloadsByPath.get(source.uploadPath);
      const download = matchingDownloads?.shift();
      if (!download) {
        throw new Error(`Upload not found: ${formatKnowledgeUploadSource(source.uploadPath)}`);
      }

      resolvedSources.push({
        kind: "upload",
        input: source.input,
        uploadPath: download.uploadPath,
        localPath: download.localPath,
      });
    }

    return await filterOkfBundleCollection(
      {
        sources: resolvedSources,
        skipped,
      },
      options.okfBundle,
      options.path,
    );
  }

  if (!options.path || !options.all) {
    throw new Error("Provide one or more source paths or use --path with --all.");
  }

  if (!isProjectUploadReference(options.path) && await fs.exists(options.path)) {
    return await filterOkfBundleCollection(
      await collectLocalFiles(
        options.path,
        options.okfBundle ? true : options.recursive,
        options.okfBundle,
      ),
      options.okfBundle,
      options.path,
    );
  }

  const displayUploadPrefix = normalizeKnowledgeInputPath(options.path);
  const uploadPrefix = normalizeProjectUploadPath(options.path);

  const listUploadsForPrefix = async (pathPrefix?: string): Promise<UploadItem[]> =>
    listAllUploads(deps.client, deps.projectSlug, {
      path: pathPrefix || undefined,
      recursive: options.okfBundle ? true : options.recursive ?? true,
      limit: 100,
    });

  const listKnowledgeUploads = async (prefix: string, toUploadPath = (path: string) => path) => {
    const list = async (pathPrefix?: string) => {
      const uploads = await listUploadsForPrefix(pathPrefix);
      deps.signal?.throwIfAborted();
      return classifyListedUploadsForKnowledge(
        uploads.map((item) => ({ ...item, path: toUploadPath(item.path) })),
        options.okfBundle,
      );
    };
    const listed = await list(
      options.okfBundle && prefix && !prefix.endsWith("/") ? `${prefix}/` : prefix || undefined,
    );
    if (
      listed.uploadTargets.length || listed.skipped.length || !prefix || prefix.endsWith("/")
    ) return listed;
    return await list(`${prefix}/`);
  };

  let { skipped, uploadTargets } = await listKnowledgeUploads(uploadPrefix);

  // `uploads/<prefix>` also names `<prefix>` in the upload store; see downloadKnowledgeUpload.
  const storePrefix = uploadPrefix === "uploads"
    ? ""
    : uploadPrefix.startsWith("uploads/")
    ? uploadPrefix.slice("uploads/".length)
    : undefined;
  if (!uploadTargets.length && skipped.length === 0 && storePrefix !== undefined) {
    ({ skipped, uploadTargets } = await listKnowledgeUploads(
      storePrefix,
      (path) => `uploads/${path}`,
    ));
  }

  if (!uploadTargets.length && skipped.length === 0) {
    throw new Error(`No supported uploads found under ${displayUploadPrefix}`);
  }

  const downloads = options.okfBundle
    ? await downloadOkfBundleUploads({
      uploadTargets,
      bundleRoot: options.path,
      skipped,
      downloadUploads: deps.downloadUploads,
    })
    : uploadTargets.length > 0
    ? await deps.downloadUploads(uploadTargets)
    : [];
  deps.signal?.throwIfAborted();
  return await filterOkfBundleCollection(
    {
      sources: downloads.map((download) => ({
        kind: "upload",
        input: options.path!,
        uploadPath: download.uploadPath,
        localPath: download.localPath,
      })),
      skipped,
    },
    options.okfBundle,
    options.path,
  );
}

const MAX_PATH_CLAIM_ATTEMPTS = 3;

/**
 * The path a source's write is claimed from. A new canonical source is named
 * after its file, not its parsed title, so concurrent runs of one source contend
 * for the same create-only path.
 */
async function claimRemotePathFor(
  createOnly: boolean,
  rootPath: string,
  source: KnowledgeSource,
  derivedRemotePath: string,
  part: number,
  pinnedSlug: string | undefined,
): Promise<string> {
  if (!createOnly) return derivedRemotePath;
  // The create-only name depends only on the pin or the source's own file name,
  // so concurrent runs of one source converge whatever title they parse. Each
  // part of one source carries its position to claim a path of its own.
  const base = pinnedSlug ?? await commandHelpers.buildKnowledgeFileSlug(source);
  return `${rootPath}/${buildPartSlug(base, part)}.md`;
}

function isConflict(error: unknown): boolean {
  return !!error && typeof error === "object" && "status" in error && error.status === 409;
}

/** One document to publish for a source: the source itself, or one of its parts. */
interface KnowledgeIngestDocument {
  parser: KnowledgeParserResult;
  /** The identity the document carries, which claims its remote path. */
  resource: string;
  legacySource: string;
  sourceKey: string;
  part: number;
  partCount: number;
}

/** Whether the part may write this file: it is free, or the part's own key owns it. */
async function ownsKnowledgePartOutput(
  path: string,
  sourceKey: string | undefined,
): Promise<boolean> {
  let existing: string;
  try {
    existing = await Deno.readTextFile(path);
  } catch (error) {
    if (isMissingKnowledgeOutput(error)) return true;
    throw error;
  }
  const metadata = inspectOkfDocument(path, existing).metadata;
  return commandHelpers.readKnowledgeIngestSourceKey(metadata) === sourceKey;
}

/**
 * Writes one part document next to the parsed source.
 *
 * The output directory persists between runs, so a part keeps the name its own
 * key already owns and takes a key-derived name when another document holds it.
 * Part 1 writes over the parsed source, which carries the same key. Every write
 * goes through the parser's claim protocol, which refuses a target that is not
 * a regular file and never writes through a symlink.
 */
async function writeKnowledgePartOutput(input: {
  outputDir: string;
  /** The parsed source's own output file, which part 1 replaces. */
  sourcePath: string;
  slug: string;
  part: KnowledgeSourcePart;
  session: KnowledgeAllocationSession;
  signal?: AbortSignal;
}): Promise<{ slug: string; path: string }> {
  const directory = dirname(input.sourcePath);
  const named = buildPartSlug(input.slug, input.part.part);
  const owned = input.part.part === 1 ? input.sourcePath : join(directory, `${named}.md`);
  const free = await ownsKnowledgePartOutput(owned, input.part.sourceKey);
  const slug = free ? named : `${named}-${(await computeHash(input.part.sourceKey)).slice(0, 8)}`;
  const path = free ? owned : join(directory, `${slug}.md`);
  // The exact writer replaces a regular file whatever wrote it, so the
  // key-derived name needs the same ownership check as the plain one.
  if (!free && !await ownsKnowledgePartOutput(path, input.part.sourceKey)) {
    throw new Error(`Knowledge part output belongs to another document: ${slug}.md`);
  }
  await input.session.directWrite(
    input.outputDir,
    () =>
      writeExactKnowledgeOutput(
        input.outputDir,
        path,
        input.part.content,
        input.signal,
        input.part.sourceKey,
      ),
  );
  return { slug, path };
}

/**
 * Splits a parsed source that needs more chunks than one atomic index request
 * allows, and writes one output file per part. Returns `undefined` when the
 * source indexes as one document.
 */
async function planKnowledgeIngestDocuments(input: {
  parser: KnowledgeParserResult;
  resource: string;
  legacySource: string;
  sourceKey: string;
  knowledgePath: string;
  outputDir: string;
  session: KnowledgeAllocationSession;
  signal?: AbortSignal;
}): Promise<KnowledgeIngestDocument[] | undefined> {
  const { parser } = input;
  let source: string;
  try {
    source = await Deno.readTextFile(parser.sandbox_output_path);
  } catch (error) {
    // Publication reads the same output and reports a missing file itself.
    if (isMissingKnowledgeOutput(error)) return undefined;
    throw error;
  }
  const parts = await planKnowledgeSourceParts({
    path: deriveKnowledgeRemotePath(
      parser.sandbox_output_path,
      input.outputDir,
      input.knowledgePath,
    ),
    source,
    resource: input.resource,
    sourceKey: input.sourceKey,
    maxChunks: MAX_INDEX_CHUNKS,
  });
  if (!parts) return undefined;
  const documents: KnowledgeIngestDocument[] = [];
  for (const part of parts) {
    const written = await writeKnowledgePartOutput({
      outputDir: input.outputDir,
      sourcePath: parser.sandbox_output_path,
      slug: parser.slug,
      part,
      session: input.session,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    documents.push({
      part: part.part,
      partCount: part.partCount,
      resource: part.resource,
      legacySource: buildPartResource(input.legacySource, part.part),
      sourceKey: part.sourceKey,
      parser: {
        ...parser,
        slug: written.slug,
        title: part.title,
        sandbox_output_path: written.path,
        suggested_project_path: deriveKnowledgeRemotePath(
          written.path,
          input.outputDir,
          input.knowledgePath,
        ),
        ...(parser.preferred_slug === undefined
          ? {}
          : { preferred_slug: buildPartSlug(parser.preferred_slug, part.part) }),
      },
    });
  }
  return documents;
}

export async function ingestResolvedSources(
  sources: KnowledgeSource[],
  options: KnowledgeIngestExecutionOptions,
  deps: {
    client: ApiClient;
    projectSlug: string;
    outputDir: string;
    runParser: typeof runKnowledgeParser;
    uploadKnowledgeFile: (
      remotePath: string,
      localPath: string,
      metadata?: Record<string, unknown>,
      storageKind?: "binary",
      expected?: RemoteFileWriteExpectation,
    ) => Promise<PublishedFileReceipt>;
    /** Stores a local original in project uploads so project readers can open it. */
    uploadOriginalFile?: (uploadPath: string, localPath: string) => Promise<void>;
    destinationBranch?: string;
    /** Resolves a source's current canonical document in the selected writable scope. */
    findRemoteKnowledgeSource?: (input: {
      rootPath: string;
      resource: string;
      legacySource: string;
      sourceKey: string;
    }) => Promise<{ path: string; versionId: string } | undefined>;
    listRemoteKnowledgeSuffixPaths?: (stem: string) => Promise<ReadonlySet<string> | undefined>;
    /** Reads a remote knowledge file, or `undefined` when it does not exist. */
    readRemoteKnowledgeFile?: (
      remotePath: string,
    ) => Promise<{ content: string; versionId?: string } | undefined>;
    /**
     * Deletes a published knowledge document at an expected version, to retire
     * a part document a source no longer needs. Writes and deletes travel the
     * same project file API under the same credential, so retiring widens no
     * scope, and the expected version keeps it from deleting a newer write.
     */
    deleteRemoteKnowledgeFile?: (
      remotePath: string,
      expected: { versionId: string },
    ) => Promise<void>;
    indexKnowledgeDocument?: (
      input: IndexKnowledgeDocumentInput,
    ) => Promise<CanonicalKnowledgeIndexReceipt | undefined>;
    eventLogger?: Logger | null;
    signal?: AbortSignal;
  },
): Promise<{
  ingested: KnowledgeIngestFileResult[];
  failed: KnowledgeIngestFailedFileResult[];
}> {
  const allocationSession = new KnowledgeAllocationSession();
  validateOkfBundleOptions(options);
  if (options.slug && sources.length !== 1) {
    throw new Error("--slug can only be used with a single explicit source.");
  }

  const rootPath = normalizeKnowledgeInputPath(options.knowledgePath).replace(/\/+$/, "");
  const canonicalRoot = rootPath === "knowledge" || rootPath.startsWith("knowledge/");
  const okfRelativePaths = buildOkfBundleRelativePaths(sources, options);
  const okfCompanionPaths = options.okfBundle && options.path
    ? await collectReferencedOkfCompanionPaths(sources, options.path)
    : new Set<string>();
  let hasBinaryCompanion = false;
  for (const source of sources) {
    const relativePath = okfRelativePaths.get(source);
    if (relativePath && okfCompanionPaths.has(relativePath)) {
      deps.signal?.throwIfAborted();
      const bytes = await Deno.readFile(source.localPath);
      if (isOkfTextCompanion(relativePath, bytes)) {
        validateOkfTextCompanionBytes(relativePath, bytes);
      } else hasBinaryCompanion = true;
    }
  }
  // Local originals stored in project uploads; only `resource` changes, the source key stays.
  const originalResources = new Map<KnowledgeSource, string>();
  const publishedResources = new Map<KnowledgeSource, string>();
  const parserSourceFields = (source: KnowledgeSource) => {
    const identity = commandHelpers.buildKnowledgeIngestIdentity(source);
    return {
      slug: options.slug,
      sourceName: commandHelpers.buildKnowledgeSourceFileName(source),
      resource: publishedResources.get(source) ?? originalResources.get(source) ??
        (canonicalRoot ? identity.resource : commandHelpers.buildKnowledgeResource(source)),
      sourceKey: identity.sourceKey,
      sourceKind: source.kind,
      sourceReference: buildSourceReference(source),
    };
  };
  const preflightParsers = new Map<KnowledgeSource, KnowledgeParserResult>();
  if (options.okfBundle && hasBinaryCompanion) {
    // Validate the complete bundle before committing any immutable absent-only asset.
    for (const source of sources) {
      deps.signal?.throwIfAborted();
      preflightParsers.set(
        source,
        await deps.runParser({
          filePath: source.localPath,
          outputDir: deps.outputDir,
          description: options.description,
          ...parserSourceFields(source),
          okfRelativePath: okfRelativePaths.get(source),
          ...(okfCompanionPaths.has(okfRelativePaths.get(source) ?? "")
            ? { okfRole: "companion" as const }
            : {}),
        }, { signal: deps.signal, allocationSession, projectDir: options.projectDir }),
      );
    }
  }
  const ingested: KnowledgeIngestFileResult[] = [];
  const failed: KnowledgeIngestFailedFileResult[] = [];
  const recordSourceFailure = (
    source: KnowledgeSource,
    sourceReference: string,
    index: number,
    message: string,
    reason: KnowledgeIngestFailureReason,
    published?: PublishedFileReceipt,
  ) => {
    deps.eventLogger?.error("Knowledge source failed", {
      phase: "file_failed",
      progress_current: index + 1,
      progress_total: sources.length,
      source_ordinal: index + 1,
      source_count: sources.length,
      source_type: classifyKnowledgeSourceType(buildKnowledgeSourceName(source)),
      source_name: buildKnowledgeSourceName(source),
      error: message,
    });

    failed.push({
      ...createFailedKnowledgeSource({
        source: sourceReference,
        localSourcePath: source.localPath,
        message,
        reason,
      }),
      ...(published ? { published } : {}),
    });
  };

  /** Whether this run publishes the source as the canonical document it may split. */
  const splitsIntoParts = (
    source: KnowledgeSource,
    storageKind: KnowledgeParserResult["storage_kind"],
  ): boolean =>
    canonicalRoot && okfRelativePaths.get(source) === undefined && storageKind !== "binary";

  /**
   * Retires the part documents an earlier ingest of this source published beyond
   * the parts it needs now, and reports each one.
   *
   * A run whose deps cannot resolve, read or delete remote documents retires
   * nothing: it has no remote scope to find a previous split in.
   */
  const retireKnowledgeParts = async (input: {
    firstPublication: PublishedFileReceipt;
    rootPath: string;
    /** The source's own identity. A part's fragment names a part, not the source. */
    parserFields: ReturnType<typeof parserSourceFields>;
    partCount: number;
    sourceName: string;
    sourceType: string;
    index: number;
  }): Promise<ObsoleteKnowledgePart[]> => {
    const findSource = deps.findRemoteKnowledgeSource;
    const readRemoteFile = deps.readRemoteKnowledgeFile;
    const deleteDocument = deps.deleteRemoteKnowledgeFile;
    if (!findSource || !readRemoteFile || !deleteDocument) return [];
    return await retireObsoleteKnowledgeParts({
      firstPublication: input.firstPublication,
      rootPath: input.rootPath,
      resource: input.parserFields.resource,
      legacySource: input.parserFields.sourceReference,
      sourceKey: input.parserFields.sourceKey,
      partCount: input.partCount,
      findSource,
      readRemoteFile,
      deleteRemoteFile: deleteDocument,
      ...(deps.signal ? { signal: deps.signal } : {}),
      onRetired: (part) =>
        deps.eventLogger?.info("Knowledge part retired", {
          phase: "part_retired",
          progress_current: input.index + 1,
          progress_total: sources.length,
          source_ordinal: input.index + 1,
          source_count: sources.length,
          source_type: input.sourceType,
          source_name: input.sourceName,
          remote_path: part.remotePath,
          part: part.part,
          part_count: input.partCount,
        }),
    });
  };

  // A source that needs more chunks than one atomic index request allows is
  // published as several part documents. Each part follows its source in the
  // queue and publishes and indexes on its own.
  const queue: Array<
    { source: KnowledgeSource; index: number; document?: KnowledgeIngestDocument }
  > = sources.map((source, index) => ({ source, index }));

  /**
   * Drops the parts of this source still queued behind a document that failed.
   *
   * Retirement finds a previous split by probing its part positions in order and
   * stops at the first one this source has no document for, so a hole in the
   * published parts hides every part behind it from a later, shorter ingest.
   * Publishing part 3 after part 2 failed opens exactly that hole, and the run
   * reports success while part 3 keeps answering. Stopping the source at its
   * first failure leaves a contiguous run instead, which the next ingest of this
   * source finds whole. The other sources stay queued and are ingested as usual.
   */
  const dropRemainingParts = (position: number, index: number): void => {
    let next = position + 1;
    while (next < queue.length && queue[next]!.index === index) next++;
    queue.splice(position + 1, next - position - 1);
  };

  // Parts are contiguous in the queue. Every source starts with a new part 1.
  let firstPublication: PublishedFileReceipt | undefined;
  for (let position = 0; position < queue.length; position++) {
    const { source, index } = queue[position]!;
    // Set once a source turns out to need parts, so that part 1 reports its own position too.
    let document = queue[position]!.document;
    deps.signal?.throwIfAborted();
    if (
      source.kind === "local" && deps.uploadOriginalFile && options.uploadOriginal !== false &&
      !options.okfBundle
    ) {
      const uploadPath = await buildOriginalUploadPath(source);
      try {
        await deps.uploadOriginalFile(uploadPath, source.localPath);
        originalResources.set(source, uploadPath);
      } catch (error) {
        deps.signal?.throwIfAborted();
        recordSourceFailure(
          source,
          buildSourceReference(source),
          index,
          `Could not upload the original to ${uploadPath}: ${getErrorMessage(error)}`,
          "upload_error",
        );
        dropRemainingParts(position, index);
        continue;
      }
    }
    // Part keys derive from the resource, so keep a local source's established
    // resource even when this invocation changes whether it uploads originals.
    if (
      !document && canonicalRoot && source.kind === "local" && !options.okfBundle &&
      deps.findRemoteKnowledgeSource && deps.readRemoteKnowledgeFile
    ) {
      try {
        const fields = parserSourceFields(source);
        const previousResource = await readPublishedKnowledgeResource({
          rootPath,
          resource: fields.resource,
          legacySource: fields.sourceReference,
          sourceKey: fields.sourceKey,
          findSource: deps.findRemoteKnowledgeSource,
          readRemoteFile: deps.readRemoteKnowledgeFile,
          signal: deps.signal,
        });
        if (previousResource) publishedResources.set(source, previousResource);
      } catch (error) {
        deps.signal?.throwIfAborted();
        recordSourceFailure(
          source,
          buildSourceReference(source),
          index,
          getErrorMessage(error),
          "retire_error",
        );
        dropRemainingParts(position, index);
        continue;
      }
    }
    const parserFields = parserSourceFields(source);
    const { sourceReference } = parserFields;
    // A part document is looked up and claimed by its own identity, never the
    // source's: a canonical document is owned by one resource and key.
    const resource = document ? document.resource : parserFields.resource;
    const sourceKey = document ? document.sourceKey : parserFields.sourceKey;
    const legacySource = document ? document.legacySource : sourceReference;

    const sourceName = buildKnowledgeSourceName(source);
    const sourceType = classifyKnowledgeSourceType(sourceName);
    if (!document) {
      deps.eventLogger?.info("Processing knowledge source", {
        phase: "file_processing",
        progress_current: index + 1,
        progress_total: sources.length,
        source_ordinal: index + 1,
        source_count: sources.length,
        source_type: sourceType,
        source_name: sourceName,
      });
    }

    let parser: KnowledgeParserResult;
    if (document) parser = document.parser;
    else {
      try {
        deps.eventLogger?.info("Starting knowledge source parser", {
          phase: "parser_started_pre_call",
          progress_unit: "file",
          progress_current: index + 1,
          progress_total: sources.length,
          source_ordinal: index + 1,
          source_count: sources.length,
          source_type: sourceType,
          source_name: sourceName,
        });
        const eventLogger = deps.eventLogger;
        const parserDeps = {
          allocationSession,
          signal: deps.signal,
          projectDir: options.projectDir,
          ...(eventLogger
            ? {
              onProgress: (event: DocumentExtractionProgressEvent) => {
                deps.signal?.throwIfAborted();
                eventLogger.info(
                  "Knowledge source extraction progress",
                  buildExtractionProgressMetadata(sourceName, event, index + 1, sources.length),
                );
              },
            }
            : {}),
        };
        parser = preflightParsers.get(source) ?? await deps.runParser({
          filePath: source.localPath,
          outputDir: deps.outputDir,
          description: options.description,
          ...parserFields,
          okfRelativePath: okfRelativePaths.get(source),
          ...(okfCompanionPaths.has(okfRelativePaths.get(source) ?? "")
            ? { okfRole: "companion" as const }
            : {}),
        }, parserDeps);
        deps.signal?.throwIfAborted();
      } catch (error) {
        deps.signal?.throwIfAborted();
        const message = getErrorMessage(error);
        recordSourceFailure(source, sourceReference, index, message, "parser_error");
        continue;
      }
      // The chunk cap applies to the canonical Markdown this run indexes. An OKF
      // bundle path and a binary asset keep the exact document they published.
      if (splitsIntoParts(source, parser.storage_kind)) {
        try {
          const documents = await planKnowledgeIngestDocuments({
            parser,
            resource,
            legacySource,
            sourceKey,
            knowledgePath: options.knowledgePath,
            outputDir: deps.outputDir,
            session: allocationSession,
            ...(deps.signal ? { signal: deps.signal } : {}),
          });
          deps.signal?.throwIfAborted();
          if (documents) {
            queue.splice(
              position + 1,
              0,
              ...documents.slice(1).map((part) => ({ source, index, document: part })),
            );
            document = documents[0]!;
            parser = document.parser;
          }
        } catch (error) {
          deps.signal?.throwIfAborted();
          const message = getErrorMessage(error);
          recordSourceFailure(source, sourceReference, index, message, "index_error");
          continue;
        }
      }
    }

    let published: PublishedFileReceipt | undefined;
    let failureReason: KnowledgeIngestFailureReason = "upload_error";
    try {
      const okfRelativePath = okfRelativePaths.get(source);
      // A pinned --slug and OKF bundle paths are exact; derived names must not overwrite another source.
      // A pin names the source's own document, so only part 1 is exact: every
      // later part's name is derived and claims its path like any generated one.
      const claimsPath = okfRelativePath === undefined &&
        (!options.slug || (document?.part ?? 1) > 1);
      const parserRemotePath = okfRelativePath === undefined
        ? deriveKnowledgeRemotePath(
          parser.sandbox_output_path,
          deps.outputDir,
          options.knowledgePath,
        )
        : deriveOkfBundleRemotePath(okfRelativePath, options.knowledgePath);
      const derivedRemotePath = claimsPath && !canonicalRoot
        ? `${rootPath}/${await commandHelpers.buildCustomKnowledgeSlug(source)}.md`
        : parserRemotePath;
      // Preserve a custom destination recovered by the local ownership index.
      // Remote claiming still verifies its source key and current version.
      const preferredRemotePath = !claimsPath
        ? undefined
        : !canonicalRoot
        ? parserRemotePath
        : parser.preferred_slug
        ? deriveKnowledgeRemotePath(
          join(deps.outputDir, `${parser.preferred_slug}.md`),
          deps.outputDir,
          options.knowledgePath,
        )
        : undefined;
      const uploadMetadata = options.okfBundle
        ? buildOkfBundleUploadMetadata(options.knowledgePath)
        : undefined;
      const findSource = claimsPath && canonicalRoot ? deps.findRemoteKnowledgeSource : undefined;
      const currentSource = await findSource?.({ rootPath, resource, legacySource, sourceKey });
      // A new canonical source's ownership is the source key in its metadata, not
      // its path, and its first write stays create-only.
      const createOnly = findSource !== undefined && !currentSource;
      const claimRemotePath = await claimRemotePathFor(
        createOnly,
        rootPath,
        source,
        derivedRemotePath,
        document?.part ?? 1,
        options.slug,
      );
      if (
        currentSource &&
        (normalizeKnowledgeInputPath(currentSource.path) !== currentSource.path ||
          !currentSource.path.startsWith(`${rootPath}/`) ||
          !currentSource.path.toLowerCase().endsWith(".md"))
      ) {
        throw new Error("Source lookup returned a path outside the requested Markdown scope");
      }
      let remotePath = derivedRemotePath;
      let uploaded: PublishedFileReceipt | undefined;
      const deleteDocument = deps.deleteRemoteKnowledgeFile;
      const publication = document && document.part > 1 && findSource && deleteDocument &&
          firstPublication
        ? {
          rootPath,
          resource: parserFields.resource,
          legacySource: sourceReference,
          sourceKey: parserFields.sourceKey,
          findSource,
          firstPublication,
        }
        : undefined;
      const absenceConflicts = new Map<string, unknown>();
      for (let attempt = 1; !uploaded; attempt += 1) {
        let claimed: { remotePath: string; expected?: RemoteFileWriteExpectation };
        if (currentSource) {
          claimed = {
            remotePath: currentSource.path,
            expected: { versionId: currentSource.versionId },
          };
        } else if (claimsPath) {
          claimed = await commandHelpers.claimGeneratedKnowledgePath({
            remotePath: claimRemotePath,
            preferredRemotePath: createOnly ? undefined : preferredRemotePath,
            resource,
            legacySource,
            sourceKey,
            sourceKind: source.kind,
            scanSuffixGaps: !canonicalRoot,
            customSource: canonicalRoot ? undefined : source,
            listSuffixPaths: deps.listRemoteKnowledgeSuffixPaths,
            absenceConflicts,
            readRemoteFile: deps.readRemoteKnowledgeFile,
          });
        } else {
          claimed = { remotePath: derivedRemotePath };
        }
        // A document found at the path after an absent lookup was published by a
        // concurrent run of this source; the first write must not overwrite it.
        const claim = createOnly
          ? { remotePath: claimed.remotePath, expected: { absent: true as const } }
          : claimed;
        remotePath = claim.remotePath;
        if (publication) await guardQueuedPart(publication);
        try {
          uploaded = await deps.uploadKnowledgeFile(
            remotePath,
            parser.sandbox_output_path,
            uploadMetadata,
            parser.storage_kind,
            claim.expected,
          );
        } catch (error) {
          // Another source took a free path after it was read: choose again. A conflict on
          // this source's own document means a newer write won, so it must not be overwritten.
          if (
            !claim.expected || !("absent" in claim.expected) ||
            attempt >= MAX_PATH_CLAIM_ATTEMPTS || !isConflict(error)
          ) {
            throw error;
          }
          absenceConflicts.set(remotePath, error);
        }
      }
      if (publication && createOnly && deleteDocument) {
        await guardQueuedPart(publication, { receipt: uploaded, deleteRemoteFile: deleteDocument });
      }
      if (remotePath !== parserRemotePath) {
        parser = { ...parser, slug: basename(remotePath).replace(/\.md$/i, "") };
      }
      published = uploaded;
      if (!document || document.part === 1) firstPublication = uploaded;
      deps.signal?.throwIfAborted();

      let canonicalIndex: CanonicalKnowledgeIndexReceipt | undefined;
      // The canonical endpoint accepts knowledge Markdown; other destinations keep generic publication.
      if (
        remotePath.startsWith("knowledge/") && /\.md$/i.test(remotePath) &&
        (!options.okfBundle || parser.document_kind === "generated" ||
          parser.document_kind === "okf_concept")
      ) {
        failureReason = "index_error";
        deps.eventLogger?.info("Indexing knowledge source", {
          phase: "file_indexing",
          remote_path: uploaded.path,
        });
        canonicalIndex = await (deps.indexKnowledgeDocument ?? indexKnowledgeDocument)({
          client: deps.client,
          projectSlug: deps.projectSlug,
          branch: deps.destinationBranch ?? options.branch ?? "main",
          published: uploaded,
          localPath: parser.sandbox_output_path,
          signal: deps.signal,
        });
        deps.signal?.throwIfAborted();
      }

      deps.eventLogger?.info("Knowledge source ingested", {
        phase: "file_completed",
        progress_current: index + 1,
        progress_total: sources.length,
        source_ordinal: index + 1,
        source_count: sources.length,
        source_type: sourceType,
        source_name: sourceName,
        remote_path: uploaded.path,
        warning_count: parser.warnings.length,
        ...(document ? { part: document.part, part_count: document.partCount } : {}),
      });

      if (parser.warnings.length > 0) {
        deps.eventLogger?.warn("Knowledge source emitted warnings", {
          phase: "file_warning",
          progress_current: index + 1,
          progress_total: sources.length,
          source_name: buildKnowledgeSourceName(source),
          warning_count: parser.warnings.length,
        });
      }

      // This run settled how many parts the source needs once its last document
      // published, so any part beyond that is left over from a longer previous
      // version and keeps answering from content the source no longer holds.
      let retired: ObsoleteKnowledgePart[] = [];
      const partCount = document?.partCount ?? 1;
      if (splitsIntoParts(source, parser.storage_kind) && (document?.part ?? 1) === partCount) {
        failureReason = "retire_error";
        if (!firstPublication) throw new Error("Missing first knowledge publication");
        retired = await retireKnowledgeParts({
          firstPublication,
          rootPath,
          parserFields,
          partCount,
          sourceName,
          sourceType,
          index,
        });
      }

      ingested.push(
        {
          ...createKnowledgeIngestResult({
            source: sourceReference,
            localSourcePath: source.localPath,
            outputPath: parser.sandbox_output_path,
            remotePath: uploaded.path,
            parser,
          }),
          ...(canonicalIndex ? { canonicalIndex } : {}),
          ...(document ? { part: document.part, partCount: document.partCount } : {}),
          // The verified version guards the delete; it is not part of the result.
          ...(retired.length > 0
            ? { retired: retired.map(({ part, remotePath }) => ({ part, remotePath })) }
            : {}),
        },
      );
    } catch (error) {
      deps.signal?.throwIfAborted();
      const message = getErrorMessage(error);
      recordSourceFailure(source, sourceReference, index, message, failureReason, published);
      dropRemainingParts(position, index);
    }
  }

  return {
    ingested,
    failed,
  };
}

/** Process effects of {@link knowledgeCommand} that a test replaces. */
export interface KnowledgeCommandDeps {
  /** Exits with the given code once the printed result has left the process. */
  exitAfterOutput?: (code: number) => Promise<void>;
}

export async function knowledgeCommand(
  args: ParsedArgs,
  deps: KnowledgeCommandDeps = {},
): Promise<void> {
  const subcommand = typeof args._[1] === "string" ? args._[1] : undefined;

  if (!subcommand || subcommand === "help") {
    showKnowledgeUsage();
    return;
  }

  // Set once the run result is reported, so the exit follows the span and the cleanup.
  let ingestExitCode = 0;

  await withSpan("cli.command.knowledge", async () => {
    switch (subcommand) {
      case "ingest": {
        const options = parseArgsOrThrow(parseKnowledgeIngestArgs, "knowledge ingest", args);
        const config = await resolveLinkedProjectConfigWithAuth(
          options.projectDir,
          options.projectSlug,
        );

        const client = createApiClient(config);
        const outputDir = options.outputDir ?? await defaultOutputRoot();
        const shouldCleanupOutputDir = options.outputDir === undefined;
        const downloadOutputDir = resolveKnowledgeDownloadOutputDir(outputDir);
        const eventLogger = createKnowledgeIngestEventLogger();

        try {
          const sourceMode = options.path ? "path_prefix" : "explicit_sources";

          eventLogger?.info("Starting knowledge ingest", {
            phase: "started",
            mode: sourceMode,
          });

          const collection = await collectKnowledgeSources(options, {
            client,
            projectSlug: config.projectSlug,
            downloadUploads: (uploadPaths) =>
              Promise.all(
                uploadPaths.map((uploadPath) =>
                  commandHelpers.downloadKnowledgeUpload(
                    uploadPath,
                    (path) =>
                      downloadUploadToFile(client, config.projectSlug, path, downloadOutputDir),
                  )
                ),
              ),
          });
          const requestedCount = collection.sources.length + collection.skipped.length;
          if (requestedCount === 0) {
            throw new Error("No supported knowledge sources were found.");
          }

          eventLogger?.info("Resolved knowledge sources", {
            phase: "sources_resolved",
            progress_total: requestedCount,
            ingestable_count: collection.sources.length,
            skipped_count: collection.skipped.length,
          });
          if (collection.skipped.length > 0) {
            eventLogger?.warn("Skipped knowledge sources", {
              phase: "sources_skipped",
              skipped_count: collection.skipped.length,
            });
          }

          const results = await ingestResolvedSources(collection.sources, options, {
            client,
            projectSlug: config.projectSlug,
            outputDir,
            runParser: runKnowledgeParser,
            findRemoteKnowledgeSource: (source) =>
              commandHelpers.findRemoteKnowledgeIngestSource({
                ...source,
                client,
                projectSlug: config.projectSlug,
                branch: options.branch,
              }),
            listRemoteKnowledgeSuffixPaths: (stem) =>
              commandHelpers.listRemoteKnowledgeSuffixPaths({
                client,
                projectSlug: config.projectSlug,
                branch: options.branch,
                stem,
              }),
            readRemoteKnowledgeFile: (remotePath) =>
              readRemoteFileIfExists(client, config.projectSlug, remotePath, {
                branch: options.branch,
              }),
            // Retiring a part writes through the same project file API, branch
            // and credential the run published it with, at the version the run
            // confirmed the part's identity at.
            deleteRemoteKnowledgeFile: (remotePath, expected) =>
              deleteRemoteFile(
                client,
                config.projectSlug,
                remotePath,
                { branch: options.branch },
                expected,
              ),
            eventLogger,
            uploadOriginalFile: async (uploadPath, localPath) => {
              await uploadLocalFileToUploads(client, config.projectSlug, uploadPath, localPath);
            },
            indexKnowledgeDocument: (indexInput) =>
              runWithVeryfrontCloudContextAsync({
                apiBaseUrl: config.apiUrl,
                apiToken: config.apiToken,
                projectSlug: config.projectSlug,
                serviceLayer: "cloud",
              }, () =>
                indexKnowledgeDocument({ ...indexInput, platformIndexWait: PLATFORM_INDEX_WAIT })),
            uploadKnowledgeFile: (remotePath, localPath, metadata, storageKind, expected) =>
              storageKind === "binary"
                ? putBinaryKnowledgeAsset({
                  client,
                  project: config.projectSlug,
                  path: remotePath,
                  localPath,
                  branch: options.branch ?? "main",
                  expected: { kind: "absent" },
                })
                : putRemoteFileFromLocal(
                  client,
                  config.projectSlug,
                  remotePath,
                  localPath,
                  undefined,
                  {
                    branch: options.branch,
                  },
                  metadata,
                  expected,
                ),
          });
          const runResult = buildKnowledgeIngestRunResult({
            requestedCount,
            sourceMode,
            knowledgePath: options.knowledgePath,
            ingested: results.ingested,
            skipped: collection.skipped,
            failed: results.failed,
            okfBundle: options.okfBundle,
          });

          eventLogger?.info("Completed knowledge ingest", {
            phase: "completed",
            progress_current: requestedCount,
            progress_total: requestedCount,
            ingested_count: runResult.summary.ingested_count,
            skipped_count: runResult.summary.skipped_count,
            failed_count: runResult.summary.failed_count,
          });

          await writeRunResultIfConfigured(runResult);
          ingestExitCode = reportKnowledgeIngestRunResult(runResult, options);
        } catch (error) {
          eventLogger?.error("Knowledge ingest failed", {
            phase: "failed",
          });
          throw error;
        } finally {
          if (shouldCleanupOutputDir) {
            await Promise.all([
              Deno.remove(outputDir, { recursive: true }).catch(() => undefined),
              Deno.remove(downloadOutputDir, { recursive: true }).catch(() => undefined),
            ]);
          }
        }
        return;
      }

      default:
        showKnowledgeUsage();
    }
  });

  // The exit waits for the printed result: a consumer that reads it through a
  // pipe must receive all of it.
  if (ingestExitCode !== 0) {
    await (deps.exitAfterOutput ?? exitProcessAfterOutput)(ingestExitCode);
  }
}
