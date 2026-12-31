import { isServerEnvironment } from "#veryfront/platform/compat/runtime.ts";
import { encodeFilePath } from "./literal-name.ts";
import {
  primordialArrayMap,
  primordialArrayPush,
} from "#veryfront/platform/compat/primordials/array.ts";
import {
  currentRequestContext,
  currentRuntimeRequestContext,
} from "#veryfront/platform/request-context-access.ts";
import { usesProjectBranchRoute } from "./project-branch-route.ts";
import { resolveRequestSignal } from "./ambient-abort.ts";
import { computeHashBytes, logger as baseLogger } from "#veryfront/utils";
import type {
  DependencyArtifactBuildResultBody,
  DependencyArtifactContentType,
} from "#veryfront/release-assets/dependency-artifact-contracts.ts";
import {
  createCanonicalVeryfrontApiTransport,
  readVeryfrontApiResponse,
  type TransportRequestInit,
  type TransportRetryConfig,
  type VeryfrontApiTransport,
  withResponseHeaderObserver,
} from "../veryfront-api-transport.ts";
import { API_CLIENT_ERROR, VeryfrontError } from "./types.ts";
import { getHostSecret } from "#veryfront/platform/compat/process/env.ts";
import {
  isHostInternalSourceApiOrigin,
  requireHostPrivateApiHttps,
  resolveHostOwnedApiBaseUrl,
  resolveHostOwnedSourceApiBaseUrl,
} from "#veryfront/config/host-api-base.ts";

const TokenBoundaryURL = URL;
const tokenBoundaryApply = Reflect.apply;
const tokenBoundaryOriginGetter = Object.getOwnPropertyDescriptor(
  TokenBoundaryURL.prototype,
  "origin",
)!.get!;
import {
  type DependencyArtifactAssetUploadResponse,
  type DependencyArtifactBuildResultResponse,
  getBranchFileDetailSchema,
  getDependencyArtifactAssetUploadResponseSchema,
  getDependencyArtifactBuildResultResponseSchema,
  getEnvironmentFileDetailSchema,
  getListBranchFileMetadataResponseSchema,
  getListBranchFilesResponseSchema,
  getListEnvironmentFilesResponseSchema,
  getListProjectsResponseSchema,
  getListReleaseFilesResponseSchema,
  getProjectSchema,
  getProjectWithEnvironmentsSchema,
  getReleaseAssetLookupResponseSchema,
  getReleaseAssetManifestBuildResponseSchema,
  getReleaseAssetManifestResponseSchema,
  getReleaseAssetManifestStateResponseSchema,
  getReleaseAssetUploadResponseSchema,
  getReleaseFileDetailSchema,
  getStyleArtifactResolveResponseSchema,
  type LookupDomainResponse,
  type PageInfo,
  type Project,
  type ProjectFile,
  type ReleaseAssetLookupResponse,
  type ReleaseAssetManifestApiResponse,
  type ReleaseAssetManifestBuildResponse,
  type ReleaseAssetManifestStateResponse,
  type ReleaseAssetUploadResponse,
} from "./schemas/index.ts";
import type { DependencyMetadataHistory } from "../dependency-metadata-history.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { SpanNames } from "#veryfront/observability/tracing/span-names.ts";
import { copyFixedUint8ArrayWithinLimit } from "../file-system-capabilities.ts";

const logger = baseLogger.component("api");

// Project metadata is on the request initialization path. Keep a stalled
// upstream from consuming the general 30-second budget on every retry.
const PROJECT_READ_TIMEOUT_MS = 5_000;
const DEFAULT_PAGE_LIMIT = 100;
const RELEASE_PAGE_HEADER = "X-Veryfront-Release-Page";
type ReleasePaging = { mode: "probe" | "bytes-v1" | undefined };
// The API takes larger pages for listings without content. A fresh credential
// lists a branch as metadata, so this keeps that listing to one request for
// typical projects instead of one per hundred files.
const METADATA_PAGE_LIMIT = 1000;
const MAX_DEPENDENCY_METADATA_HISTORY_RESPONSE_BYTES = 1024 * 1024;
const IntrinsicArrayIsArray = Array.isArray;
const IntrinsicJSONParse = JSON.parse;
const IntrinsicObjectCreate = Object.create;
const IntrinsicObjectDefineProperty = Object.defineProperty;
const IntrinsicObjectFreeze = Object.freeze;
const IntrinsicObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const IntrinsicObjectGetPrototypeOf = Object.getPrototypeOf;
const IntrinsicReflectOwnKeys = Reflect.ownKeys;
const IntrinsicObjectPrototype = Object.prototype;
const IntrinsicNumberIsSafeInteger = Number.isSafeInteger;
const IntrinsicRegExpExec = RegExp.prototype.exec;
const MetadataProjectIdPattern =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;

function invalidMetadataHistoryResponse(): Error {
  return API_CLIENT_ERROR.create({
    detail: "Veryfront API dependency metadata history contains an invalid response",
    status: 502,
  });
}

function metadataRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || IntrinsicArrayIsArray(value)) {
    throw invalidMetadataHistoryResponse();
  }
  return value as Record<string, unknown>;
}

function metadataField(value: Record<string, unknown> | readonly unknown[], key: string): unknown {
  const descriptor = IntrinsicObjectGetOwnPropertyDescriptor(value, key);
  if (!descriptor || !("value" in descriptor)) throw invalidMetadataHistoryResponse();
  return descriptor.value;
}

function metadataEntry(value: unknown): DependencyMetadataHistory["entries"][number] {
  const entry = metadataRecord(value);
  const expiresAt = metadataField(entry, "expires_at");
  if (typeof expiresAt !== "number" || !IntrinsicNumberIsSafeInteger(expiresAt) || expiresAt < 0) {
    throw invalidMetadataHistoryResponse();
  }
  return IntrinsicObjectFreeze({
    dependencies: parseDependencyMetadataMap(metadataField(entry, "dependencies")),
    expiresAt,
  });
}

function parseMetadataHistoryResponse(
  value: unknown,
  expectedProjectId: string,
  expectedBranch: string | null,
): DependencyMetadataHistory {
  const response = metadataRecord(value);
  const version = metadataField(response, "version");
  const projectId = metadataField(response, "project_id");
  const branch = metadataField(response, "branch");
  const rawEntries = metadataField(response, "entries");
  if (
    version !== 1 || typeof projectId !== "string" ||
    tokenBoundaryApply(IntrinsicRegExpExec, MetadataProjectIdPattern, [projectId]) === null ||
    (branch !== null && typeof branch !== "string")
  ) throw invalidMetadataHistoryResponse();
  if (projectId !== expectedProjectId || branch !== expectedBranch) {
    throw API_CLIENT_ERROR.create({
      detail: "Veryfront API dependency metadata history identity mismatch",
      status: 502,
    });
  }
  if (!IntrinsicArrayIsArray(rawEntries) || rawEntries.length > 16) {
    throw invalidMetadataHistoryResponse();
  }
  const entries: Array<DependencyMetadataHistory["entries"][number]> = [];
  for (let index = 0; index < rawEntries.length; index++) {
    IntrinsicObjectDefineProperty(entries, `${index}`, {
      configurable: false,
      enumerable: true,
      writable: false,
      value: metadataEntry(metadataField(rawEntries, `${index}`)),
    });
  }
  return IntrinsicObjectFreeze({
    version: 1,
    projectId,
    branch,
    entries: IntrinsicObjectFreeze(entries),
  });
}

function parseDependencyMetadataMap(raw: unknown): Readonly<Record<string, string>> {
  return parseRawKeyDependencyMap(
    raw,
    "dependency metadata history",
    "version",
    (value): value is string => typeof value === "string",
  );
}

/**
 * Copy a package-keyed map without rebuilding it through a record schema, so
 * every own key, including `__proto__`, survives exactly as the API sent it.
 */
function parseRawKeyDependencyMap<Value extends string>(
  raw: unknown,
  subject: string,
  valueLabel: string,
  isValue: (value: unknown) => value is Value,
): Readonly<Record<string, Value>> {
  if (typeof raw !== "object" || raw === null || IntrinsicArrayIsArray(raw)) {
    throw API_CLIENT_ERROR.create({
      detail: `Veryfront API ${subject} contains an invalid dependency map`,
      status: 502,
    });
  }
  const prototype = IntrinsicObjectGetPrototypeOf(raw);
  if (prototype !== IntrinsicObjectPrototype && prototype !== null) {
    throw API_CLIENT_ERROR.create({
      detail: `Veryfront API ${subject} contains an invalid dependency map`,
      status: 502,
    });
  }

  const result = IntrinsicObjectCreate(null) as Record<string, Value>;
  const keys = IntrinsicReflectOwnKeys(raw);
  let index = 0;
  while (index < keys.length) {
    const key = keys[index++];
    if (typeof key !== "string") {
      throw API_CLIENT_ERROR.create({
        detail: `Veryfront API ${subject} contains an invalid dependency name`,
        status: 502,
      });
    }
    const descriptor = IntrinsicObjectGetOwnPropertyDescriptor(raw, key);
    if (
      descriptor === undefined || !("value" in descriptor) || !descriptor.enumerable ||
      !isValue(descriptor.value)
    ) {
      throw API_CLIENT_ERROR.create({
        detail: `Veryfront API ${subject} contains an invalid dependency ${valueLabel}`,
        status: 502,
      });
    }
    IntrinsicObjectDefineProperty(result, key, {
      configurable: false,
      enumerable: true,
      value: descriptor.value,
      writable: false,
    });
  }
  return IntrinsicObjectFreeze(result);
}

function invalidDependencyResolutionResponse(): Error {
  return API_CLIENT_ERROR.create({
    detail: "Veryfront API dependency resolution contains an invalid response",
    status: 502,
  });
}

function resolutionField(value: Record<string, unknown>, key: string): unknown {
  const descriptor = IntrinsicObjectGetOwnPropertyDescriptor(value, key);
  if (!descriptor || !("value" in descriptor)) throw invalidDependencyResolutionResponse();
  return descriptor.value;
}

function parseDependencyResolutionResponse(value: unknown): DependencyResolution {
  if (value === null || typeof value !== "object" || IntrinsicArrayIsArray(value)) {
    throw invalidDependencyResolutionResponse();
  }
  const response = value as Record<string, unknown>;
  const persisted = resolutionField(response, "persisted");
  if (typeof persisted !== "boolean") throw invalidDependencyResolutionResponse();
  return IntrinsicObjectFreeze({
    pins: parseRawKeyDependencyMap(
      resolutionField(response, "pins"),
      "dependency resolution",
      "version",
      (pin): pin is string => typeof pin === "string",
    ),
    persisted,
    skipped: parseRawKeyDependencyMap(
      resolutionField(response, "skipped"),
      "dependency resolution",
      "skip reason",
      (reason): reason is DependencySkipReason => reason === "declaration_changed",
    ),
  });
}

/** Why a requested package was not written to package.json. */
export type DependencySkipReason = "declaration_changed";

/** Input for `client.dependencies.resolve()`. */
export interface ResolveDependenciesInput {
  /** npm specifiers: a bare name, `name@exact` or `name@range`. 1-100 entries. */
  specifiers: readonly string[];
  /** Branch name or ID. Omit, or pass `null` or `"main"`, for the main branch. */
  branch?: string | null;
  /**
   * The declaration the caller observed for each requested package, `null` when
   * the package was absent. When set, the keys must equal the requested package
   * names, and a package whose declaration changed is skipped instead of written.
   */
  expectedDeclarations?: Readonly<Record<string, string | null>>;
  /** Caller-owned cancellation signal for the API request. */
  signal?: AbortSignal;
}

/**
 * Result of `client.dependencies.resolve()`. A requested package that is in
 * neither `pins` nor `skipped` did not resolve (unknown package or registry
 * failure) and was not written.
 */
export interface DependencyResolution {
  /** Exact version for every requested package that resolved, keyed by package name. */
  readonly pins: Readonly<Record<string, string>>;
  /** `false` when writing package.json failed. The caller can retry. */
  readonly persisted: boolean;
  /** Requested packages left unchanged because their declaration changed. */
  readonly skipped: Readonly<Record<string, DependencySkipReason>>;
}

function requireBoundedFileContentLimit(maximumBytes: number): number {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0) {
    throw new RangeError("File content maximumBytes must be a positive safe integer");
  }
  return maximumBytes;
}

function requireBoundedFileContentBytes(raw: unknown, maximumBytes: number): Uint8Array {
  return copyFixedUint8ArrayWithinLimit(raw, maximumBytes, "Veryfront API file content");
}

export type TokenProvider = () => string;

/** One request's validator. Only a consistent set of pages can supply a new tag. */
export interface SourceRevision {
  ifNoneMatch?: string;
  etag?: string;
  notModified?: boolean;
}

export interface ListFilesOptions {
  sourceRevision?: SourceRevision;
  cursor?: string;
  limit?: number;
  path?: string;
  pattern?: string;
  sortBy?: "path" | "updated_at";
  sortOrder?: "asc" | "desc";
  /** Branch listings only: list file metadata and checksums without `content`. */
  withoutContent?: boolean;
  signal?: AbortSignal;
}

/**
 * Every branch listing field except `content`. `size_bytes` is the size field;
 * `size` is its earlier spelling, selected beside it so an API that answers only
 * `size` still returns a file size.
 */
const BRANCH_FILE_METADATA_FIELDS = "(id,version_id,path,size_bytes,size,type,updated_at,checksum)";

/**
 * The `ref` content selector for a branch. An empty reference addresses main,
 * as the route treats an omitted selector.
 */
function branchFileRef(branchRef: string): string {
  return branchRef === "" ? "main" : `branch:${branchRef}`;
}

export interface FileListResult {
  files: ProjectFile[];
  page_info: PageInfo;
  release_id?: string;
  release_version?: string | null;
  environment_id?: string;
  environment_name?: string;
}

export interface FileDetail {
  path: string;
  content: string;
  id?: string;
  version_id?: string;
  type?: string;
  size?: number;
  updated_at?: string;
  release_id?: string;
  release_version?: string | null;
}

export interface GetFileOptions {
  /** True when the caller is probing an optional candidate and expects a possible 404. */
  expectedMissing?: boolean;
  /** Caller-owned cancellation signal for the backing API request. */
  signal?: AbortSignal;
}

/**
 * Selects the style artifact record. Set exactly one of `branch`,
 * `environmentName` or `releaseId`. The type does not enforce this: the API
 * rejects any other combination with a validation error.
 */
export interface StyleArtifactSelector {
  branch?: string;
  environmentName?: string;
  releaseId?: string;
}

/** Input for `client.styleArtifacts.get()`. */
export interface GetStyleArtifactInput extends StyleArtifactSelector {
  styleProfileHash: string;
}

/** Input for `client.styleArtifacts.startBuild()`. */
export interface StartStyleArtifactBuildInput extends GetStyleArtifactInput {
  /** Queue a new build even when the record is ready or building. */
  force?: boolean;
}

/** Input for `client.styleArtifacts.update()`. */
export interface UpdateStyleArtifactInput extends GetStyleArtifactInput {
  /** Defaults to `"ready"`. */
  status?: "building" | "ready" | "failed";
  artifactHash?: string;
  assetPath?: string;
  contentType?: string;
  etag?: string;
  buildRunId?: string;
  failureReason?: string;
}

/**
 * Current compiled-CSS record for one style profile and one branch,
 * environment or release. A missing record has `status: "missing"`.
 */
export interface StyleArtifact {
  status: "ready" | "missing" | "building" | "failed";
  artifactHash?: string;
  assetPath?: string;
  etag?: string;
  contentType?: string;
  buildRunId?: string;
  failureReason?: string;
  updatedAt?: string;
}

/** @deprecated Use `GetStyleArtifactInput`. */
export type ResolveStyleArtifactInput = GetStyleArtifactInput;
/** @deprecated Use `StartStyleArtifactBuildInput`. */
export type EnsureStyleArtifactBuildInput = StartStyleArtifactBuildInput;
/** @deprecated Use `UpdateStyleArtifactInput`. */
export type UpsertStyleArtifactInput = UpdateStyleArtifactInput;
/** @deprecated Use `StyleArtifact`. */
export type ProjectStyleArtifactResolution = StyleArtifact;

function buildListParams(options: ListFilesOptions): URLSearchParams {
  const {
    cursor,
    limit = DEFAULT_PAGE_LIMIT,
    path,
    pattern,
    sortBy = "updated_at",
    sortOrder = "desc",
  } = options;

  const params = new URLSearchParams({
    limit: String(limit),
    sort_by: sortBy,
    sort_order: sortOrder,
  });

  if (cursor) params.set("cursor", cursor);
  if (path) params.set("path", path);
  if (pattern) params.set("pattern", pattern);

  return params;
}

function addRuntimeServerFunctionAccess(params: URLSearchParams): URLSearchParams {
  params.set("include_server_functions", "true");
  return params;
}

function mapProjectFile<T extends ProjectFile>(file: T): ProjectFile {
  return {
    id: file.id,
    version_id: file.version_id,
    path: file.path,
    content: file.content,
    type: file.type,
    size: file.size,
    updated_at: file.updated_at,
    ...(typeof file.checksum === "string" ? { checksum: file.checksum } : {}),
  };
}

function buildStyleArtifactParams(input: GetStyleArtifactInput): URLSearchParams {
  const params = new URLSearchParams({
    style_profile_hash: input.styleProfileHash,
  });

  if (input.branch) params.set("branch", input.branch);
  if (input.environmentName) params.set("environment_name", input.environmentName);
  if (input.releaseId) params.set("release_id", input.releaseId);

  return params;
}

function mapStyleArtifact(raw: unknown): StyleArtifact {
  const response = getStyleArtifactResolveResponseSchema().parse(raw);
  return {
    status: response.status,
    artifactHash: response.artifact_hash,
    assetPath: response.asset_path,
    etag: response.etag,
    contentType: response.content_type,
    buildRunId: response.build_run_id,
    failureReason: response.failure_reason,
    updatedAt: response.updated_at,
  };
}

async function listAllFiles(
  list: (cursor?: string) => Promise<FileListResult>,
): Promise<ProjectFile[]> {
  const allFiles: ProjectFile[] = [];
  let cursor: string | undefined;

  do {
    const result = await list(cursor);
    for (let index = 0; index < result.files.length; index++) {
      primordialArrayPush(allFiles, result.files[index]!);
    }
    cursor = result.page_info.next ?? undefined;
  } while (cursor);

  return allFiles;
}

function isPrivateSourceCredential(token: string): boolean {
  const source = currentRequestContext();
  const execution = currentRuntimeRequestContext();
  return Boolean(source?.token && source.token === token && execution?.token !== token);
}

export class VeryfrontAPIOperations {
  #tokenProvider: TokenProvider;
  private transport: VeryfrontApiTransport<unknown>;

  constructor(
    private apiBaseUrl: string,
    tokenOrProvider: string | TokenProvider,
    retryConfig: TransportRetryConfig,
    private projectId?: string,
  ) {
    this.#tokenProvider = typeof tokenOrProvider === "string"
      ? () => tokenOrProvider
      : tokenOrProvider;
    this.transport = createCanonicalVeryfrontApiTransport(
      apiBaseUrl,
      () => {
        const token = this.#tokenProvider();
        const isStoredLogin = token === getHostSecret("VERYFRONT_API_TOKEN");
        if (
          isStoredLogin ||
          (isPrivateSourceCredential(token) && !isHostInternalSourceApiOrigin(apiBaseUrl))
        ) {
          requireHostPrivateApiHttps(apiBaseUrl);
          const selectedOrigin = tokenBoundaryApply(
            tokenBoundaryOriginGetter,
            new TokenBoundaryURL(apiBaseUrl),
            [],
          );
          const hostOrigin = tokenBoundaryApply(
            tokenBoundaryOriginGetter,
            new TokenBoundaryURL(
              isStoredLogin ? resolveHostOwnedApiBaseUrl() : resolveHostOwnedSourceApiBaseUrl(),
            ),
            [],
          );
          if (selectedOrigin !== hostOrigin) {
            throw API_CLIENT_ERROR.create({
              detail: "Host-private credentials require the host API origin",
              status: 401,
            });
          }
        }
        return token;
      },
      retryConfig,
    );
  }

  setTokenProvider(provider: TokenProvider): void {
    this.#tokenProvider = provider;
  }

  getToken(): string {
    const token = this.#tokenProvider();
    const isStoredLogin = token === getHostSecret("VERYFRONT_API_TOKEN");
    if (isStoredLogin || isPrivateSourceCredential(token)) {
      throw API_CLIENT_ERROR.create({
        detail: "Host-private credentials cannot be read",
        status: 401,
      });
    }
    return token;
  }

  setProjectId(projectId: string): void {
    this.projectId = projectId;
  }

  getProjectId(): string {
    if (this.projectId) return this.projectId;

    throw API_CLIENT_ERROR.create({
      detail: "Veryfront API client not initialized. Call initialize() with a project ID first.",
    });
  }

  async listProjects(options?: {
    search?: string;
    limit?: number;
    sortBy?: string;
    sortOrder?: "asc" | "desc";
  }): Promise<Project[]> {
    const params = new URLSearchParams();
    if (options?.search) params.set("search", options.search);
    if (options?.limit) params.set("limit", String(options.limit));
    if (options?.sortBy) params.set("sort_by", options.sortBy);
    if (options?.sortOrder) params.set("sort_order", options.sortOrder);

    const query = params.toString();
    const raw = await this.request(query ? `/projects?${query}` : "/projects");
    return getListProjectsResponseSchema().parse(raw).data;
  }

  async getProject(projectRef: string, signal?: AbortSignal): Promise<Project> {
    const raw = await this.request(`/projects/${encodeURIComponent(projectRef)}`, {
      signal,
      timeoutMs: PROJECT_READ_TIMEOUT_MS,
    });
    return getProjectSchema().parse(raw);
  }

  async readDependencyMetadataHistory(
    projectRef: string,
    expectedProjectId: string,
    requestedBranch: string | null,
    signal?: AbortSignal,
  ): Promise<DependencyMetadataHistory> {
    const branch = requestedBranch === "main" ? null : requestedBranch;
    const params = new URLSearchParams();
    if (branch !== null) params.set("branch", branch);
    const query = params.toString();
    const endpoint = `/projects/${encodeURIComponent(projectRef)}/dependencies/history${
      query ? `?${query}` : ""
    }`;
    const raw = await this.request(endpoint, {
      returnText: true,
      maxResponseBytes: MAX_DEPENDENCY_METADATA_HISTORY_RESPONSE_BYTES,
      includeErrorBodyInDiagnostics: false,
      signal,
    });
    let decoded: unknown;
    try {
      if (typeof raw !== "string") throw new TypeError("Expected JSON text");
      decoded = IntrinsicJSONParse(raw);
    } catch {
      throw API_CLIENT_ERROR.create({
        detail: "Veryfront API dependency metadata history contains invalid JSON",
        status: 502,
      });
    }
    // Host data bypasses generic validator plugins and array-copy hooks.
    return parseMetadataHistoryResponse(decoded, expectedProjectId, branch);
  }

  async resolveDependencies(
    projectRef: string,
    input: ResolveDependenciesInput,
  ): Promise<DependencyResolution> {
    const branch = input.branch === "main" ? null : input.branch ?? null;
    const endpoint = `/projects/${encodeURIComponent(projectRef)}/dependencies/resolve`;
    logger.debug("resolveDependencies", {
      projectRef,
      branch,
      specifierCount: input.specifiers.length,
    });
    const raw = await this.request(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        specifiers: input.specifiers,
        ...(branch === null ? {} : { branch }),
        ...(input.expectedDeclarations === undefined
          ? {}
          : { expected_declarations: input.expectedDeclarations }),
      }),
      signal: input.signal,
      // A replay finds the pins already exact and leaves them unchanged.
      replaySafe: true,
    });
    return parseDependencyResolutionResponse(raw);
  }

  // The branch endpoint honors include_server_functions for the renderer's
  // project credential. The general files endpoint filters those routes out.
  // Keep the same source selection for discovery, execution and bounded reads.
  #branchFilesUrl(
    projectRef: string,
    branchRef: string,
    pathOrId?: string,
    options?: ListFilesOptions,
  ): string {
    const params = addRuntimeServerFunctionAccess(
      options ? buildListParams(options) : new URLSearchParams(),
    );
    let base = "/projects/" + encodeURIComponent(projectRef);
    if (usesProjectBranchRoute(this)) {
      if (branchRef === "." || branchRef === "..") {
        throw API_CLIENT_ERROR.create({ detail: "Invalid branch name", status: 400 });
      }
      base += "/branches/" + encodeURIComponent(branchRef || "main");
    } else {
      params.set("ref", branchFileRef(branchRef));
    }
    if (options?.withoutContent) params.set("fields", BRANCH_FILE_METADATA_FIELDS);
    const suffix = pathOrId === undefined ? "" : "/" + encodeFilePath(pathOrId);
    return base + "/files" + suffix + "?" + params;
  }

  async listBranchFiles(
    projectRef: string,
    branchRef = "main",
    options: ListFilesOptions = {},
  ): Promise<FileListResult> {
    const url = this.#branchFilesUrl(projectRef, branchRef, undefined, options);
    logger.debug("listBranchFiles", { projectRef, branchRef, pattern: options.pattern });

    const revision = options.sourceRevision;
    const conditional = !options.cursor && options.withoutContent
      ? revision?.ifNoneMatch
      : undefined;
    let needsListing = false;
    let raw = await this.request(url, {
      signal: options.signal,
      ...(revision && {
        headers: {
          "X-Veryfront-Source-Revision": "1",
          ...(conditional && { "If-None-Match": conditional }),
        },
        onResponse: async (response, init, url, signal) => {
          const tag = response.headers.get("etag");
          const etag = tag && /^W\/"vf-source-v1-[a-f0-9]{64}"$/.test(tag) ? tag : undefined;
          if (conditional && response.status === 304) {
            // An intermediary may strip or rewrite the tag. A bodyless reply
            // cannot be used as a listing or certify the previous snapshot.
            needsListing = etag !== conditional;
            revision.etag = needsListing ? undefined : etag;
            revision.notModified = !needsListing;
            return null;
          }
          const body = await readVeryfrontApiResponse(response, init, url, signal);
          // A generic page ETag, a missing tag or a change between pages
          // cannot certify this listing on a subsequent request.
          revision.etag = !options.cursor || revision.etag === etag ? etag : undefined;
          revision.notModified = false;
          return body;
        },
      }),
    });
    if (needsListing) {
      raw = await this.request(url, { signal: options.signal });
    }
    if (revision?.notModified) {
      return { files: [], page_info: { self: null, first: null, next: null, prev: null } };
    }
    const response = options.withoutContent
      ? getListBranchFileMetadataResponseSchema().parse(raw)
      : getListBranchFilesResponseSchema().parse(raw);

    return {
      files: response.data.map(mapProjectFile),
      page_info: response.page_info,
    };
  }

  async listAllBranchFiles(
    projectRef: string,
    branchRef = "main",
    options: Omit<ListFilesOptions, "cursor"> = {},
  ): Promise<ProjectFile[]> {
    const listPages = (limit: number) =>
      listAllFiles((cursor) =>
        this.listBranchFiles(projectRef, branchRef, { ...options, cursor, limit })
      );
    let allFiles: ProjectFile[];
    if (options.withoutContent) {
      try {
        allFiles = await listPages(METADATA_PAGE_LIMIT);
      } catch (error) {
        // An API without large metadata pages rejects the page size; any other
        // rejection of the metadata query repeats and surfaces from here.
        if (!(error instanceof VeryfrontError && (error.status === 400 || error.status === 422))) {
          throw error;
        }
        allFiles = await listPages(DEFAULT_PAGE_LIMIT);
      }
    } else {
      allFiles = await listPages(DEFAULT_PAGE_LIMIT);
    }

    logger.debug("listAllBranchFiles DONE", {
      projectRef,
      branchRef,
      totalFiles: allFiles.length,
    });

    return allFiles;
  }

  getBranchFile(
    projectRef: string,
    branchRef: string,
    pathOrId: string,
    options: GetFileOptions = {},
  ): Promise<FileDetail> {
    return withSpan(
      SpanNames.API_GET_FILE,
      async () => {
        const url = this.#branchFilesUrl(projectRef, branchRef, pathOrId);
        logger.debug("getBranchFile", { projectRef, branchRef, pathOrId });

        const raw = await this.request(url, {
          expected404: options.expectedMissing === true,
          signal: options.signal,
        });
        const response = getBranchFileDetailSchema().parse(raw);

        return {
          path: response.path,
          content: response.content,
          id: response.id,
          ...(response.version_id === undefined ? {} : { version_id: response.version_id }),
          type: response.type,
          size: response.size,
          updated_at: response.updated_at,
        };
      },
      {
        "api.operation": "getBranchFile",
        "api.project": projectRef,
        "api.branch": branchRef,
        "api.path": pathOrId,
      },
    );
  }

  getBranchFileContentBytesWithinLimit(
    projectRef: string,
    branchRef: string,
    pathOrId: string,
    maximumBytes: number,
    options: GetFileOptions = {},
  ): Promise<Uint8Array> {
    const admittedMaximum = requireBoundedFileContentLimit(maximumBytes);
    return withSpan(
      SpanNames.API_GET_FILE,
      async () => {
        const url = this.#branchFilesUrl(projectRef, branchRef, pathOrId);
        const raw = await this.request(url, {
          expected404: options.expectedMissing === true,
          jsonStringFieldWithinLimit: { fieldName: "content", maximumBytes: admittedMaximum },
          signal: options.signal,
        });
        return requireBoundedFileContentBytes(raw, admittedMaximum);
      },
      {
        "api.operation": "getBranchFileContentBytesWithinLimit",
        "api.project": projectRef,
        "api.branch": branchRef,
        "api.path": pathOrId,
      },
    );
  }

  async listEnvironmentFiles(
    projectRef: string,
    environmentName = "production",
    options: ListFilesOptions = {},
  ): Promise<FileListResult> {
    const params = addRuntimeServerFunctionAccess(buildListParams(options));
    const url = `/projects/${encodeURIComponent(projectRef)}/environments/${
      encodeURIComponent(environmentName)
    }/files?${params}`;
    logger.debug("listEnvironmentFiles", {
      projectRef,
      environmentName,
      pattern: options.pattern,
    });

    const raw = await this.request(url, { signal: options.signal });
    const response = getListEnvironmentFilesResponseSchema().parse(raw);

    return {
      files: response.data.map(mapProjectFile),
      page_info: response.page_info,
      release_id: response.release_id,
      release_version: response.release_version,
      environment_id: response.environment_id,
      environment_name: response.environment_name,
    };
  }

  async listAllEnvironmentFiles(
    projectRef: string,
    environmentName = "production",
    options: Omit<ListFilesOptions, "cursor"> = {},
  ): Promise<ProjectFile[]> {
    const allFiles = await listAllFiles((cursor) =>
      this.listEnvironmentFiles(projectRef, environmentName, {
        ...options,
        cursor,
        limit: DEFAULT_PAGE_LIMIT,
      })
    );

    logger.debug("listAllEnvironmentFiles", {
      projectRef,
      environmentName,
      totalFiles: allFiles.length,
    });

    return allFiles;
  }

  getEnvironmentFile(
    projectRef: string,
    environmentName: string,
    pathOrId: string,
    options: GetFileOptions = {},
  ): Promise<FileDetail> {
    return withSpan(
      SpanNames.API_GET_FILE,
      async () => {
        const params = addRuntimeServerFunctionAccess(new URLSearchParams());
        const url = `/projects/${encodeURIComponent(projectRef)}/environments/${
          encodeURIComponent(environmentName)
        }/files/${encodeFilePath(pathOrId)}?${params}`;
        logger.debug("getEnvironmentFile", { projectRef, environmentName, pathOrId });

        const raw = await this.request(url, {
          expected404: options.expectedMissing === true,
          signal: options.signal,
        });
        const response = getEnvironmentFileDetailSchema().parse(raw);

        return {
          path: response.path,
          content: response.content,
          id: response.id,
          version_id: response.version_id,
          release_id: response.release_id,
          release_version: response.release_version,
        };
      },
      {
        "api.operation": "getEnvironmentFile",
        "api.project": projectRef,
        "api.environment": environmentName,
        "api.path": pathOrId,
      },
    );
  }

  getEnvironmentFileContentBytesWithinLimit(
    projectRef: string,
    environmentName: string,
    pathOrId: string,
    maximumBytes: number,
    options: GetFileOptions = {},
  ): Promise<Uint8Array> {
    const admittedMaximum = requireBoundedFileContentLimit(maximumBytes);
    return withSpan(
      SpanNames.API_GET_FILE,
      async () => {
        const params = addRuntimeServerFunctionAccess(new URLSearchParams());
        const url = `/projects/${encodeURIComponent(projectRef)}/environments/${
          encodeURIComponent(environmentName)
        }/files/${encodeFilePath(pathOrId)}?${params}`;
        const raw = await this.request(url, {
          expected404: options.expectedMissing === true,
          jsonStringFieldWithinLimit: { fieldName: "content", maximumBytes: admittedMaximum },
          signal: options.signal,
        });
        return requireBoundedFileContentBytes(raw, admittedMaximum);
      },
      {
        "api.operation": "getEnvironmentFileContentBytesWithinLimit",
        "api.project": projectRef,
        "api.environment": environmentName,
        "api.path": pathOrId,
      },
    );
  }

  async listReleaseFiles(
    projectRef: string,
    version = "latest",
    options: ListFilesOptions = {},
    signal?: AbortSignal,
  ): Promise<FileListResult> {
    return this.#releasePage(projectRef, version, options, signal ?? options.signal);
  }

  async #releasePage(
    projectRef: string,
    version: string,
    options: ListFilesOptions,
    signal?: AbortSignal,
    paging?: ReleasePaging,
  ): Promise<FileListResult> {
    const params = addRuntimeServerFunctionAccess(buildListParams(options));
    // With no explicit limit an older replica still serves its default page.
    if (paging?.mode === "bytes-v1") params.delete("limit");
    const url = `/projects/${encodeURIComponent(projectRef)}/releases/${
      encodeURIComponent(version)
    }/files?${params}`;
    logger.debug("listReleaseFiles", { projectRef, version, pattern: options.pattern });

    const init = paging?.mode
      ? withResponseHeaderObserver(
        { signal, headers: { [RELEASE_PAGE_HEADER]: paging.mode } },
        (headers) => {
          paging.mode = headers.get(RELEASE_PAGE_HEADER) === "bytes-v1" ? "bytes-v1" : undefined;
        },
      )
      : { signal };
    const raw = await this.request(url, init);
    const response = getListReleaseFilesResponseSchema().parse(raw);

    return {
      files: primordialArrayMap(response.data, mapProjectFile),
      page_info: response.page_info,
      release_id: response.release_id,
      release_version: response.release_version,
    };
  }

  async listAllReleaseFiles(
    projectRef: string,
    version = "latest",
    options: Omit<ListFilesOptions, "cursor"> = {},
    signal?: AbortSignal,
  ): Promise<ProjectFile[]> {
    const requestSignal = signal ?? options.signal;
    // Negotiate per listing. A missing or unfamiliar reply keeps subsequent
    // requests on the ordinary 100-file contract, including during rollouts.
    // Older APIs do not allow this probe on a browser preflight.
    const paging: ReleasePaging = { mode: isServerEnvironment() ? "probe" : undefined };
    return listAllFiles((cursor) =>
      this.#releasePage(
        projectRef,
        version,
        { ...options, cursor, limit: DEFAULT_PAGE_LIMIT },
        requestSignal,
        paging,
      )
    );
  }

  getReleaseFile(
    projectRef: string,
    version: string,
    pathOrId: string,
    options: GetFileOptions = {},
  ): Promise<FileDetail> {
    return withSpan(
      SpanNames.API_GET_FILE,
      async () => {
        const params = addRuntimeServerFunctionAccess(new URLSearchParams());
        const url = `/projects/${encodeURIComponent(projectRef)}/releases/${
          encodeURIComponent(version)
        }/files/${encodeFilePath(pathOrId)}?${params}`;
        logger.debug("getReleaseFile", { projectRef, version, pathOrId });

        const raw = await this.request(url, {
          expected404: options.expectedMissing === true,
          signal: options.signal,
        });
        const response = getReleaseFileDetailSchema().parse(raw);

        return {
          path: response.path,
          content: response.content,
          id: response.id,
          version_id: response.version_id,
          release_id: response.release_id,
          release_version: response.release_version,
        };
      },
      {
        "api.operation": "getReleaseFile",
        "api.project": projectRef,
        "api.version": version,
        "api.path": pathOrId,
      },
    );
  }

  getReleaseFileContentBytesWithinLimit(
    projectRef: string,
    version: string,
    pathOrId: string,
    maximumBytes: number,
    options: GetFileOptions = {},
  ): Promise<Uint8Array> {
    const admittedMaximum = requireBoundedFileContentLimit(maximumBytes);
    return withSpan(
      SpanNames.API_GET_FILE,
      async () => {
        const params = addRuntimeServerFunctionAccess(new URLSearchParams());
        const url = `/projects/${encodeURIComponent(projectRef)}/releases/${
          encodeURIComponent(version)
        }/files/${encodeFilePath(pathOrId)}?${params}`;
        const raw = await this.request(url, {
          expected404: options.expectedMissing === true,
          jsonStringFieldWithinLimit: { fieldName: "content", maximumBytes: admittedMaximum },
          signal: options.signal,
        });
        return requireBoundedFileContentBytes(raw, admittedMaximum);
      },
      {
        "api.operation": "getReleaseFileContentBytesWithinLimit",
        "api.project": projectRef,
        "api.version": version,
        "api.path": pathOrId,
      },
    );
  }

  lookupProjectByDomain(
    domain: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<LookupDomainResponse | null> {
    return withSpan(
      SpanNames.API_DOMAIN_LOOKUP,
      async () => {
        const domainWithoutPort = domain.replace(/:\d+$/, "");
        const url = `/projects/${encodeURIComponent(domainWithoutPort)}`;
        logger.debug("lookupProjectByDomain", { domain });

        try {
          const raw = await this.request(url, {
            signal: options.signal,
            timeoutMs: PROJECT_READ_TIMEOUT_MS,
          });
          const project = getProjectWithEnvironmentsSchema().parse(raw);

          const matchingEnv = project.environments?.find((env) =>
            env.domains?.some((d) => d.toLowerCase() === domainWithoutPort.toLowerCase())
          );

          const response: LookupDomainResponse = {
            project_id: project.id,
            project_slug: project.slug,
            project_name: project.name,
            environment: matchingEnv ? { id: matchingEnv.id, name: matchingEnv.name } : null,
            release_id: matchingEnv?.active_release_id ?? null,
          };

          logger.debug("Domain lookup result", {
            domain,
            projectSlug: response.project_slug,
            environment: response.environment?.name,
          });

          return response;
        } catch (error) {
          if (error instanceof VeryfrontError && error.status === 404) {
            logger.debug("No project found for domain", { domain });
            return null;
          }
          throw error;
        }
      },
      { "api.domain": domain },
    );
  }

  async getStyleArtifact(
    projectRef: string,
    input: GetStyleArtifactInput,
  ): Promise<StyleArtifact> {
    const params = buildStyleArtifactParams(input);
    const url = `/projects/${encodeURIComponent(projectRef)}/style-artifacts/current?${params}`;
    logger.debug("getStyleArtifact", {
      projectRef,
      branch: input.branch,
      environmentName: input.environmentName,
      releaseId: input.releaseId,
      styleProfileHash: input.styleProfileHash,
    });

    return mapStyleArtifact(await this.request(url));
  }

  async startStyleArtifactBuild(
    projectRef: string,
    input: StartStyleArtifactBuildInput,
  ): Promise<StyleArtifact> {
    const url = `/projects/${encodeURIComponent(projectRef)}/style-artifacts/current/builds`;
    logger.debug("startStyleArtifactBuild", {
      projectRef,
      branch: input.branch,
      environmentName: input.environmentName,
      releaseId: input.releaseId,
      styleProfileHash: input.styleProfileHash,
      force: input.force ?? false,
    });

    return mapStyleArtifact(
      await this.request(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          style_profile_hash: input.styleProfileHash,
          branch: input.branch,
          environment_name: input.environmentName,
          release_id: input.releaseId,
          force: input.force ?? false,
        }),
        // Without force the API reuses a ready or building artifact.
        replaySafe: input.force !== true,
      }),
    );
  }

  async updateStyleArtifact(
    projectRef: string,
    input: UpdateStyleArtifactInput,
    signal?: AbortSignal,
  ): Promise<StyleArtifact> {
    const url = `/projects/${encodeURIComponent(projectRef)}/style-artifacts/current`;
    logger.debug("updateStyleArtifact", {
      projectRef,
      branch: input.branch,
      environmentName: input.environmentName,
      releaseId: input.releaseId,
      styleProfileHash: input.styleProfileHash,
      status: input.status ?? "ready",
      artifactHash: input.artifactHash,
    });

    return mapStyleArtifact(
      await this.request(url, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          style_profile_hash: input.styleProfileHash,
          branch: input.branch,
          environment_name: input.environmentName,
          release_id: input.releaseId,
          status: input.status ?? "ready",
          artifact_hash: input.artifactHash,
          asset_path: input.assetPath,
          content_type: input.contentType,
          etag: input.etag,
          build_run_id: input.buildRunId,
          failure_reason: input.failureReason,
        }),
        signal,
      }),
    );
  }

  /** @deprecated Use `getStyleArtifact`. */
  resolveStyleArtifact(projectRef: string, input: GetStyleArtifactInput): Promise<StyleArtifact> {
    return this.getStyleArtifact(projectRef, input);
  }

  /** @deprecated Use `startStyleArtifactBuild`. */
  ensureStyleArtifactBuild(
    projectRef: string,
    input: StartStyleArtifactBuildInput,
  ): Promise<StyleArtifact> {
    return this.startStyleArtifactBuild(projectRef, input);
  }

  /** @deprecated Use `updateStyleArtifact`. */
  upsertStyleArtifact(
    projectRef: string,
    input: UpdateStyleArtifactInput,
    signal?: AbortSignal,
  ): Promise<StyleArtifact> {
    return this.updateStyleArtifact(projectRef, input, signal);
  }

  // ===========================================================================
  // Dependency artifact build operations
  // ===========================================================================

  async writeDependencyArtifactAsset(
    artifactId: string,
    attemptCount: number,
    contentHash: string,
    contentType: DependencyArtifactContentType,
    bytes: Uint8Array<ArrayBuffer>,
    signal?: AbortSignal,
  ): Promise<DependencyArtifactAssetUploadResponse> {
    if (await computeHashBytes(bytes) !== contentHash) {
      throw API_CLIENT_ERROR.create({
        detail: "Dependency artifact content hash does not match the upload body",
        status: 400,
      });
    }
    const url = `/dependency-artifacts/${
      encodeURIComponent(artifactId)
    }/attempts/${attemptCount}/assets/${contentHash}`;
    logger.debug("writeDependencyArtifactAsset", {
      attemptCount,
      contentHash,
      contentType,
      size: bytes.byteLength,
    });
    const raw = await this.request(url, {
      method: "PUT",
      headers: { "Content-Type": contentType },
      body: bytes as BodyInit,
      signal,
    });
    return getDependencyArtifactAssetUploadResponseSchema().parse(raw);
  }

  async createDependencyArtifactBuildResult(
    artifactId: string,
    attemptCount: number,
    result: DependencyArtifactBuildResultBody,
    signal?: AbortSignal,
  ): Promise<DependencyArtifactBuildResultResponse> {
    const url = `/dependency-artifacts/${
      encodeURIComponent(artifactId)
    }/attempts/${attemptCount}/result`;
    logger.debug("createDependencyArtifactBuildResult", {
      attemptCount,
      outcome: result.outcome,
    });
    const raw = await this.request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(result),
      signal,
      // The attempt in the path fences the write: a replay cannot apply twice.
      replaySafe: true,
    });
    return getDependencyArtifactBuildResultResponseSchema().parse(raw);
  }

  // ===========================================================================
  // Release Asset Manifest operations
  // ===========================================================================

  async startReleaseAssetManifestBuild(
    projectRef: string,
    version: string,
    signal?: AbortSignal,
  ): Promise<ReleaseAssetManifestBuildResponse> {
    const url = `/projects/${encodeURIComponent(projectRef)}/releases/${
      encodeURIComponent(version)
    }/asset-manifest/builds`;
    logger.debug("startReleaseAssetManifestBuild", { projectRef, version });

    const raw = await this.request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal,
      // The API re-claims a begun build idempotently.
      replaySafe: true,
    });
    return getReleaseAssetManifestBuildResponseSchema().parse(raw);
  }

  /** Which of the given hashes the project's latest published release assets already include. */
  async lookupReleaseAssets(
    projectRef: string,
    version: string,
    contentHashes: readonly string[],
    signal?: AbortSignal,
  ): Promise<ReleaseAssetLookupResponse> {
    const url = `/projects/${encodeURIComponent(projectRef)}/releases/${
      encodeURIComponent(version)
    }/asset-manifest/assets/lookup`;
    logger.debug("lookupReleaseAssets", { projectRef, version, count: contentHashes.length });

    const raw = await this.request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content_hashes: contentHashes }),
      signal,
      // Changes nothing, so a repeat is harmless.
      replaySafe: true,
    });
    return getReleaseAssetLookupResponseSchema().parse(raw);
  }

  async writeReleaseAsset(
    projectRef: string,
    version: string,
    contentHash: string,
    contentType: string,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<ReleaseAssetUploadResponse> {
    const url = `/projects/${encodeURIComponent(projectRef)}/releases/${
      encodeURIComponent(version)
    }/asset-manifest/assets`;
    logger.debug("writeReleaseAsset", {
      projectRef,
      version,
      contentHash,
      contentType,
      size: bytes.byteLength,
    });

    const raw = await this.request(url, {
      method: "POST",
      headers: {
        "Content-Type": contentType,
        "x-vf-content-hash": contentHash,
      },
      body: bytes as BodyInit,
      signal,
      // Content-addressed: the API acknowledges a duplicate hash as existing.
      replaySafe: true,
    });
    return getReleaseAssetUploadResponseSchema().parse(raw);
  }

  async writeReleaseAssetManifest(
    projectRef: string,
    version: string,
    manifest: unknown,
    signal?: AbortSignal,
  ): Promise<ReleaseAssetManifestStateResponse> {
    const url = `/projects/${encodeURIComponent(projectRef)}/releases/${
      encodeURIComponent(version)
    }/asset-manifest`;
    logger.debug("writeReleaseAssetManifest", { projectRef, version });

    const raw = await this.request(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(manifest),
      signal,
    });
    return getReleaseAssetManifestStateResponseSchema().parse(raw);
  }

  async updateReleaseAssetManifestState(
    projectRef: string,
    version: string,
    state: "partial" | "failed",
    error?: string,
    signal?: AbortSignal,
    manifestVersion?: number,
  ): Promise<ReleaseAssetManifestStateResponse> {
    const url = `/projects/${encodeURIComponent(projectRef)}/releases/${
      encodeURIComponent(version)
    }/asset-manifest/state`;
    logger.debug("updateReleaseAssetManifestState", { projectRef, version, state });

    const raw = await this.request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        state,
        ...(error ? { error } : {}),
        ...(manifestVersion === undefined ? {} : { manifest_version: manifestVersion }),
      }),
      signal,
      // Sets an absolute state, so a replay has the same effect.
      replaySafe: true,
    });
    return getReleaseAssetManifestStateResponseSchema().parse(raw);
  }

  /** @deprecated Use `startReleaseAssetManifestBuild`. */
  beginReleaseAssetManifestBuild(
    projectRef: string,
    version: string,
    signal?: AbortSignal,
  ): Promise<ReleaseAssetManifestBuildResponse> {
    return this.startReleaseAssetManifestBuild(projectRef, version, signal);
  }

  /** @deprecated Use `writeReleaseAsset`. */
  uploadReleaseAsset(
    projectRef: string,
    version: string,
    contentHash: string,
    contentType: string,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<ReleaseAssetUploadResponse> {
    return this.writeReleaseAsset(projectRef, version, contentHash, contentType, bytes, signal);
  }

  /** @deprecated Use `writeReleaseAssetManifest`. */
  putReleaseAssetManifest(
    projectRef: string,
    version: string,
    manifest: unknown,
    signal?: AbortSignal,
  ): Promise<ReleaseAssetManifestStateResponse> {
    return this.writeReleaseAssetManifest(projectRef, version, manifest, signal);
  }

  /** @deprecated Use `updateReleaseAssetManifestState`. */
  reportReleaseAssetManifestState(
    projectRef: string,
    version: string,
    state: "partial" | "failed",
    error?: string,
    signal?: AbortSignal,
    manifestVersion?: number,
  ): Promise<ReleaseAssetManifestStateResponse> {
    return this.updateReleaseAssetManifestState(
      projectRef,
      version,
      state,
      error,
      signal,
      manifestVersion,
    );
  }

  async getReleaseAssetManifest(
    projectRef: string,
    version: string,
    signal?: AbortSignal,
  ): Promise<ReleaseAssetManifestApiResponse> {
    const url = `/projects/${encodeURIComponent(projectRef)}/releases/${
      encodeURIComponent(version)
    }/asset-manifest`;
    logger.debug("getReleaseAssetManifest", { projectRef, version });

    const raw = await this.request(url, { signal });
    return getReleaseAssetManifestResponseSchema().parse(raw);
  }

  private request(endpoint: string, options: TransportRequestInit = {}): Promise<unknown> {
    return withSpan(
      SpanNames.API_REQUEST,
      () => {
        const signal = resolveRequestSignal(options.signal);
        return this.transport.request(
          `${this.apiBaseUrl}${endpoint}`,
          signal === options.signal ? options : { ...options, signal },
        );
      },
      { "api.endpoint": endpoint, "api.base_url": this.apiBaseUrl },
    );
  }
}

Object.freeze(VeryfrontAPIOperations.prototype);
