import { logger as baseLogger } from "#veryfront/utils";
import { registerProjectBranchReader } from "./project-branch-route.ts";
import { readCredentialClaim } from "../credential-claim.ts";
import { throwIfAborted } from "#veryfront/utils/abort.ts";
import {
  cancelSharedInitialization,
  drainSharedInitialization,
  isSharedInitializationAborted,
  joinSharedInitialization,
  onSharedInitializationSettled,
  type SharedInitialization,
  startSharedInitialization,
} from "../shared-initialization.ts";
import {
  type DependencyResolution,
  type FileDetail,
  type FileListResult,
  type GetFileOptions,
  type GetStyleArtifactInput,
  type ListFilesOptions,
  type ResolveDependenciesInput,
  type StartStyleArtifactBuildInput,
  type StyleArtifact,
  type TokenProvider,
  type UpdateStyleArtifactInput,
  VeryfrontAPIOperations,
} from "./operations.ts";
import { isNameWithExtension } from "./literal-name.ts";
import { API_CLIENT_ERROR, type VeryfrontAPIConfig, VeryfrontError } from "./types.ts";
import type {
  DependencyArtifactBuildResultBody,
  DependencyArtifactContentType,
} from "#veryfront/release-assets/dependency-artifact-contracts.ts";
import {
  currentRequestContext,
  currentRuntimeRequestContext,
} from "#veryfront/platform/request-context-access.ts";
import type { DependencyMetadataHistory } from "../dependency-metadata-history.ts";

const logger = baseLogger.component("veryfront-api-client");
const IntrinsicObjectDefineProperty = Object.defineProperty;
const IntrinsicObjectFreeze = Object.freeze;
const IntrinsicObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const IntrinsicReflectOwnKeys = Reflect.ownKeys;

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_INITIAL_RETRY_DELAY_MS = 1_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 10_000;
const DEFAULT_SEARCH_LIMIT = 100;
const requestTokens = new WeakMap<object, string>();
const sourceContextClients = new WeakSet<object>();
const WeakSetPrototypeHas = WeakSet.prototype.has;
const WeakSetPrototypeAdd = WeakSet.prototype.add;
const IntrinsicReflectApply = Reflect.apply;
const WeakMapPrototypeGet = WeakMap.prototype.get;
const WeakMapPrototypeSet = WeakMap.prototype.set;
const WeakMapPrototypeDelete = WeakMap.prototype.delete;

/** @internal Install a request credential without crossing the public prototype surface. */
export function setPrivateVeryfrontApiClientRequestToken(
  client: VeryfrontApiClient,
  token: string,
): void {
  IntrinsicReflectApply(WeakMapPrototypeSet, requestTokens, [client, token]);
}

/** @internal Bind a framework-owned filesystem client to source authority. */
export function enablePrivateVeryfrontApiClientSourceContext(client: VeryfrontApiClient): void {
  IntrinsicReflectApply(WeakSetPrototypeAdd, sourceContextClients, [client]);
}

/**
 * File context for API operations.
 * - branch: Draft/working copy from a specific branch
 * - environment: Deployed content from an environment (production, preview, staging)
 * - release: Specific release version
 */
export type FileContext =
  | { type: "branch"; name: string }
  | { type: "environment"; name: string }
  | { type: "release"; version: string };

/** Input for `client.dependencies.getHistory()`. */
export interface GetDependencyHistoryInput {
  /** Branch name or ID. Omit, or pass `null` or `"main"`, for the main branch. */
  branch?: string | null;
  /** Caller-owned cancellation signal for the API request. */
  signal?: AbortSignal;
}

/** Dependency operations of a {@linkcode VeryfrontApiClient}. */
export interface VeryfrontApiDependencies {
  /** Read up to 16 recent package.json dependency snapshots for a branch. */
  getHistory(input?: GetDependencyHistoryInput): Promise<DependencyMetadataHistory>;
  /** Pin npm specifiers to exact versions in the branch's package.json. */
  resolve(input: ResolveDependenciesInput): Promise<DependencyResolution>;
}

/**
 * Style artifact operations of a {@linkcode VeryfrontApiClient}. A style
 * artifact is the compiled-CSS record for one style profile and one branch,
 * environment or release. The Veryfront runtime uses these operations; the
 * project reference defaults to the client's project.
 */
export interface VeryfrontApiStyleArtifacts {
  /** Get the current record. A missing record has `status: "missing"`. */
  get(input: GetStyleArtifactInput, projectRef?: string): Promise<StyleArtifact>;
  /** Record the state of the compiled CSS. This does not upload the CSS file. */
  update(
    input: UpdateStyleArtifactInput,
    projectRef?: string,
    signal?: AbortSignal,
  ): Promise<StyleArtifact>;
  /** Start a background CSS build, or return the record that is ready or building. */
  startBuild(input: StartStyleArtifactBuildInput, projectRef?: string): Promise<StyleArtifact>;
}

/**
 * Typed client for the Veryfront API. `dependencies.getHistory()` and
 * `dependencies.resolve()` read and pin a project's npm dependencies;
 * `readDependencyMetadataHistory()` is a deprecated alias of `dependencies.getHistory()`.
 * `styleArtifacts.get()`, `styleArtifacts.update()` and `styleArtifacts.startBuild()`
 * manage the compiled-CSS record that the Veryfront runtime uses;
 * `resolveStyleArtifact()`, `upsertStyleArtifact()` and `ensureStyleArtifactBuild()`
 * are their deprecated aliases.
 * `listReleaseFiles()`, `listAllReleaseFiles()` and `getReleaseFile()` read the files a
 * release pins; the release is an ID, a version or `latest`, and the results keep their
 * snake_case fields. `startReleaseAssetManifestBuild()`, `lookupReleaseAssets()`,
 * `writeReleaseAsset()`, `writeReleaseAssetManifest()` and `updateReleaseAssetManifestState()` build a release's
 * asset manifest; `beginReleaseAssetManifestBuild()`, `uploadReleaseAsset()`,
 * `putReleaseAssetManifest()` and `reportReleaseAssetManifestState()` are their deprecated
 * aliases. `listEnvironmentFiles()`, `listAllEnvironmentFiles()` and
 * `getEnvironmentFile()` read the files an environment serves, addressed by environment
 * name; `lookupProjectByDomain()` finds the project and environment behind a custom
 * domain. See https://veryfront.com/docs/cloud/apis/environments.
 */
export class VeryfrontApiClient {
  private config: VeryfrontAPIConfig & {
    retry: Required<NonNullable<VeryfrontAPIConfig["retry"]>>;
  };
  private operations: VeryfrontAPIOperations;
  private requestProjectSlug?: string;
  private requestContext?: FileContext;
  private requestBranch?: string | null;
  private useContextualToken = false;
  private initialized = false;
  private initializationFlight?: SharedInitialization;
  /** Cached project data from initialization - avoids redundant API calls */
  private cachedProjectData?: Awaited<ReturnType<VeryfrontAPIOperations["getProject"]>>;
  /** Kept off `config`: a plain property is readable by any code holding the client. */
  readonly #apiToken: string | undefined;
  #dependencies?: VeryfrontApiDependencies;
  #styleArtifacts?: VeryfrontApiStyleArtifacts;

  constructor(config: VeryfrontAPIConfig) {
    const retryConfig = {
      maxRetries: config.retry?.maxRetries ?? DEFAULT_MAX_RETRIES,
      initialDelay: config.retry?.initialDelay ?? DEFAULT_INITIAL_RETRY_DELAY_MS,
      maxDelay: config.retry?.maxDelay ?? DEFAULT_MAX_RETRY_DELAY_MS,
    };

    const { apiToken, ...publicConfig } = config;
    this.#apiToken = apiToken;
    this.config = { ...publicConfig, retry: retryConfig };

    const tokenProvider: TokenProvider = () => {
      const requestContext = this.useContextualToken
        ? (IntrinsicReflectApply(WeakSetPrototypeHas, sourceContextClients, [this])
          ? currentRequestContext()
          : currentRuntimeRequestContext())
        : null;
      if (requestContext) {
        if (requestContext.token) return requestContext.token;
        if (this.#apiToken) return this.#apiToken;
        throw API_CLIENT_ERROR.create({ detail: "No API token available", status: 401 });
      }
      const requestToken = IntrinsicReflectApply(WeakMapPrototypeGet, requestTokens, [this]) as
        | string
        | undefined;
      if (requestToken !== undefined) return requestToken;
      if (this.#apiToken) return this.#apiToken;
      throw API_CLIENT_ERROR.create({ detail: "No API token available", status: 401 });
    };

    this.operations = new VeryfrontAPIOperations(
      this.config.apiBaseUrl,
      tokenProvider,
      retryConfig,
    );
    if (publicConfig.proxyMode === true && publicConfig.projectId) {
      registerProjectBranchReader(
        this.operations,
        () =>
          IntrinsicReflectApply(WeakSetPrototypeHas, sourceContextClients, [this]) &&
          readCredentialClaim(tokenProvider(), "projectId") === publicConfig.projectId,
      );
    }
  }

  // =============================================================================
  // Configuration
  // =============================================================================

  isProxyMode(): boolean {
    return this.config.proxyMode === true;
  }

  setRequestToken(token: string): void {
    IntrinsicReflectApply(WeakMapPrototypeSet, requestTokens, [this, token]);
  }

  enableContextualToken(): void {
    this.useContextualToken = true;
  }

  clearRequestToken(): void {
    IntrinsicReflectApply(WeakMapPrototypeDelete, requestTokens, [this]);
  }

  setProjectSlug(slug: string): void {
    this.requestProjectSlug = slug;
  }

  getProjectSlug(): string | undefined {
    return this.requestProjectSlug ?? this.config.projectSlug;
  }

  /** Throws a structured error when no project slug is configured, instead of passing `undefined` to API calls. */
  private requireProjectSlug(): string {
    const slug = this.getProjectSlug();
    if (!slug) {
      throw API_CLIENT_ERROR.create({
        detail:
          "No project slug configured — call setProjectSlug() or provide projectSlug in the config before making project-scoped API calls",
        status: 400,
      });
    }
    return slug;
  }

  clearProjectSlug(): void {
    this.requestProjectSlug = undefined;
  }

  setContext(context: FileContext): void {
    this.requestContext = context;
  }

  getContext(): FileContext {
    return this.requestContext ?? { type: "branch", name: "main" };
  }

  clearContext(): void {
    this.requestContext = undefined;
  }

  getToken(): string {
    return this.operations.getToken();
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  // Branch-related setters for backward compatibility with adapter
  setRequestBranch(branch: string | null): void {
    this.requestBranch = branch;

    if (branch) {
      this.setContext({ type: "branch", name: branch });
      return;
    }

    this.clearContext();
  }

  getRequestBranch(): string | null | undefined {
    return this.requestBranch;
  }

  clearRequestBranch(): void {
    this.requestBranch = undefined;
    this.clearContext();
  }

  // =============================================================================
  // Initialization
  // =============================================================================

  async initialize(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    const slug = this.getProjectSlug();
    logger.debug("initialize() called", {
      slug,
      initialized: this.initialized,
      hasPendingPromise: !!this.initializationFlight,
    });

    if (this.initializationFlight && isSharedInitializationAborted(this.initializationFlight)) {
      await drainSharedInitialization(this.initializationFlight, signal);
      return await this.initialize(signal);
    }

    if (this.initialized) {
      logger.debug("Already initialized", { slug });
      return;
    }

    let flight = this.initializationFlight;
    if (!flight) {
      flight = this.startInitializationFlight();
    }
    await joinSharedInitialization(flight, signal);
  }

  /** @internal Retain ownership of the physical client initialization after caller abort. */
  async initializeForHost(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    if (this.initializationFlight && isSharedInitializationAborted(this.initializationFlight)) {
      await drainSharedInitialization(this.initializationFlight);
      return await this.initializeForHost(signal);
    }

    if (this.initialized) return;

    const flight = this.initializationFlight ?? this.startInitializationFlight();
    try {
      await joinSharedInitialization(flight, signal);
    } finally {
      await drainSharedInitialization(flight);
    }
  }

  private startInitializationFlight(): SharedInitialization {
    const flight = startSharedInitialization((sharedSignal) => this.doInitialize(sharedSignal));
    this.initializationFlight = flight;
    onSharedInitializationSettled(flight, () => {
      if (this.initializationFlight === flight) this.initializationFlight = undefined;
    });
    return flight;
  }

  private async doInitialize(signal?: AbortSignal): Promise<void> {
    const initStartTime = performance.now();
    const slug = this.getProjectSlug();
    logger.debug("doInitialize START", { slug });

    if (!slug) {
      throw API_CLIENT_ERROR.create({
        detail: "No project slug available for initialization",
        status: 400,
      });
    }

    if (this.config.projectId) {
      logger.debug("Using known projectId", {
        slug,
        projectId: this.config.projectId,
        duration: `${(performance.now() - initStartTime).toFixed(2)}ms`,
      });
      this.operations.setProjectId(this.config.projectId);
      this.initialized = true;
      return;
    }

    // Use getProject directly instead of listProjects - more efficient and works
    // with tokens that have project access but not list access
    logger.debug("Calling getProject API", { slug });
    const getProjectStart = performance.now();
    const project = await this.operations.getProject(slug, signal);
    logger.debug("getProject API completed", {
      slug,
      projectId: project.id,
      apiDuration: `${(performance.now() - getProjectStart).toFixed(2)}ms`,
    });

    // Cache the project data to avoid redundant API calls
    // Adapter can use getCachedProject() instead of calling getProject() again
    this.cachedProjectData = project;
    throwIfAborted(signal);
    this.operations.setProjectId(project.id);
    this.initialized = true;
    logger.debug("doInitialize DONE", {
      slug,
      projectId: project.id,
      totalDuration: `${(performance.now() - initStartTime).toFixed(2)}ms`,
    });
  }

  reset(): void {
    this.initialized = false;
    cancelSharedInitialization(this.initializationFlight ?? undefined);
    this.operations.setProjectId("");
  }

  getProjectId(): string {
    return this.operations.getProjectId();
  }

  /**
   * Get the cached project data from initialization.
   * Returns undefined if not yet initialized or if projectId was provided in config.
   * Use this instead of calling getProject() to avoid redundant API calls.
   */
  getCachedProject(): Awaited<ReturnType<VeryfrontAPIOperations["getProject"]>> | undefined {
    return this.cachedProjectData;
  }

  // =============================================================================
  // Project Operations
  // =============================================================================

  /**
   * Lists the projects the credential can read (`listProjects`, `GET /projects`).
   * Returns the first page only; the response's page cursor is not followed.
   */
  listProjects() {
    return this.operations.listProjects();
  }

  /**
   * Reads one project by UUID or slug (`getProject`, `GET /projects/{project_reference}`).
   * Defaults to the client's configured project slug.
   */
  getProject(projectRef?: string, signal?: AbortSignal) {
    return this.operations.getProject(projectRef ?? this.requireProjectSlug(), signal);
  }

  /**
   * Dependencies: the npm packages in the project's package.json.
   *
   * - `getHistory({ branch })` reads up to 16 recent dependency snapshots. The
   *   client must be initialized, because the response is checked against the
   *   project ID and the requested branch.
   * - `resolve({ specifiers, branch, expectedDeclarations })` pins npm
   *   specifiers to exact versions in the branch's package.json.
   */
  get dependencies(): VeryfrontApiDependencies {
    if (!this.#dependencies) {
      this.#dependencies = IntrinsicObjectFreeze({
        getHistory: (input: GetDependencyHistoryInput = {}) =>
          // Dispatch through the instance method so a reader installed on this
          // client applies to both names.
          this.readDependencyMetadataHistory(input.branch ?? null, input.signal),
        resolve: (input: ResolveDependenciesInput) =>
          this.operations.resolveDependencies(this.requireProjectSlug(), input),
      });
    }
    return this.#dependencies;
  }

  /** @deprecated Use `client.dependencies.getHistory({ branch, signal })`. */
  readDependencyMetadataHistory(
    branch: string | null,
    signal?: AbortSignal,
  ): Promise<DependencyMetadataHistory> {
    return this.operations.readDependencyMetadataHistory(
      this.requireProjectSlug(),
      this.getProjectId(),
      branch,
      signal,
    );
  }

  // =============================================================================
  // File Operations (context-aware)
  // =============================================================================

  listFiles(
    options: ListFilesOptions = {},
    context: FileContext = this.getContext(),
  ): Promise<FileListResult> {
    return this.listFilesByContext(this.requireProjectSlug(), context, options);
  }

  listAllFiles(
    options: Omit<ListFilesOptions, "cursor"> = {},
    context: FileContext = this.getContext(),
  ) {
    const projectRef = this.requireProjectSlug();

    switch (context.type) {
      case "branch":
        return this.operations.listAllBranchFiles(projectRef, context.name, options);
      case "environment":
        return this.operations.listAllEnvironmentFiles(projectRef, context.name, options);
      case "release":
        return this.operations.listAllReleaseFiles(
          projectRef,
          context.version,
          options,
          options.signal,
        );
    }
  }

  getFile(
    pathOrId: string,
    options: GetFileOptions = {},
    context: FileContext = this.getContext(),
  ): Promise<FileDetail> {
    const projectRef = this.requireProjectSlug();

    switch (context.type) {
      case "branch":
        return this.operations.getBranchFile(projectRef, context.name, pathOrId, options);
      case "environment":
        return this.operations.getEnvironmentFile(projectRef, context.name, pathOrId, options);
      case "release":
        return this.operations.getReleaseFile(projectRef, context.version, pathOrId, options);
    }
  }

  async getFileContent(
    pathOrId: string,
    options: GetFileOptions = {},
    context: FileContext = this.getContext(),
  ): Promise<string> {
    const file = await this.getFile(pathOrId, options, context);
    return file.content;
  }

  getFileContentBytesWithinLimit(
    pathOrId: string,
    maximumBytes: number,
    options: GetFileOptions = {},
    context: FileContext = this.getContext(),
  ): Promise<Uint8Array> {
    const projectRef = this.requireProjectSlug();
    switch (context.type) {
      case "branch":
        return this.operations.getBranchFileContentBytesWithinLimit(
          projectRef,
          context.name,
          pathOrId,
          maximumBytes,
          options,
        );
      case "environment":
        return this.operations.getEnvironmentFileContentBytesWithinLimit(
          projectRef,
          context.name,
          pathOrId,
          maximumBytes,
          options,
        );
      case "release":
        return this.operations.getReleaseFileContentBytesWithinLimit(
          projectRef,
          context.version,
          pathOrId,
          maximumBytes,
          options,
        );
    }
  }

  async getOptionalFileContent(pathOrId: string): Promise<string> {
    const file = await this.getFile(pathOrId, { expectedMissing: true });
    return file.content;
  }

  // =============================================================================
  // Branch-specific Operations
  // =============================================================================

  listBranchFiles(branchName = "main", options: ListFilesOptions = {}) {
    return this.operations.listBranchFiles(this.requireProjectSlug(), branchName, options);
  }

  getBranchFile(branchName: string, pathOrId: string, options: GetFileOptions = {}) {
    return this.operations.getBranchFile(this.requireProjectSlug(), branchName, pathOrId, options);
  }

  // =============================================================================
  // Environment-specific Operations
  // =============================================================================

  /**
   * List one page of the files an environment serves (its deployed release).
   * Calls `GET /projects/{project_reference}/environments/{environment_name}/files`
   * for the client's project; the environment is addressed by name.
   */
  listEnvironmentFiles(environmentName = "production", options: ListFilesOptions = {}) {
    return this.operations.listEnvironmentFiles(
      this.requireProjectSlug(),
      environmentName,
      options,
    );
  }

  /** List every file an environment serves, following `page_info` cursors. */
  listAllEnvironmentFiles(
    environmentName = "production",
    options: Omit<ListFilesOptions, "cursor"> = {},
  ) {
    return this.operations.listAllEnvironmentFiles(
      this.requireProjectSlug(),
      environmentName,
      options,
    );
  }

  /**
   * Read one file an environment serves, by path or file ID. Calls
   * `GET /projects/{project_reference}/environments/{environment_name}/files/{file_path}`.
   */
  getEnvironmentFile(environmentName: string, pathOrId: string) {
    return this.operations.getEnvironmentFile(this.requireProjectSlug(), environmentName, pathOrId);
  }

  // =============================================================================
  // Release-specific Operations
  // =============================================================================

  listReleaseFiles(version = "latest", options: ListFilesOptions = {}, signal?: AbortSignal) {
    return this.operations.listReleaseFiles(this.requireProjectSlug(), version, options, signal);
  }

  listAllReleaseFiles(
    version = "latest",
    options: Omit<ListFilesOptions, "cursor"> = {},
    signal?: AbortSignal,
  ) {
    return this.operations.listAllReleaseFiles(this.requireProjectSlug(), version, options, signal);
  }

  getReleaseFile(version: string, pathOrId: string) {
    return this.operations.getReleaseFile(this.requireProjectSlug(), version, pathOrId);
  }

  // =============================================================================
  // Domain Lookup
  // =============================================================================

  /**
   * Find the project and environment a custom domain serves. Passes the domain
   * (without a port) as `project_reference` to `GET /projects/{project_reference}`
   * and resolves `null` when the API answers 404.
   */
  lookupProjectByDomain(domain: string, options: { signal?: AbortSignal } = {}) {
    return this.operations.lookupProjectByDomain(domain, options);
  }

  /**
   * Style artifacts: the compiled-CSS record for one style profile and one
   * branch, environment or release. The Veryfront runtime uses these operations.
   *
   * - `get(input)` returns the current record (ready, building, failed or missing).
   * - `update(input)` records the state of the compiled CSS. It does not upload the file.
   * - `startBuild(input)` starts a background build unless the record is ready or building.
   */
  get styleArtifacts(): VeryfrontApiStyleArtifacts {
    if (!this.#styleArtifacts) {
      // Dispatch through the instance methods so a replacement installed on a
      // deprecated name applies to both names.
      this.#styleArtifacts = IntrinsicObjectFreeze({
        get: (input: GetStyleArtifactInput, projectRef?: string) =>
          this.resolveStyleArtifact(input, projectRef),
        update: (input: UpdateStyleArtifactInput, projectRef?: string, signal?: AbortSignal) =>
          this.upsertStyleArtifact(input, projectRef, signal),
        startBuild: (input: StartStyleArtifactBuildInput, projectRef?: string) =>
          this.ensureStyleArtifactBuild(input, projectRef),
      });
    }
    return this.#styleArtifacts;
  }

  /** @deprecated Use `client.styleArtifacts.get(input, projectRef)`. */
  resolveStyleArtifact(
    input: GetStyleArtifactInput,
    projectRef = this.requireProjectSlug(),
  ): Promise<StyleArtifact> {
    return this.operations.getStyleArtifact(projectRef, input);
  }

  /** @deprecated Use `client.styleArtifacts.startBuild(input, projectRef)`. */
  ensureStyleArtifactBuild(
    input: StartStyleArtifactBuildInput,
    projectRef = this.requireProjectSlug(),
  ): Promise<StyleArtifact> {
    return this.operations.startStyleArtifactBuild(projectRef, input);
  }

  /** @deprecated Use `client.styleArtifacts.update(input, projectRef, signal)`. */
  upsertStyleArtifact(
    input: UpdateStyleArtifactInput,
    projectRef = this.requireProjectSlug(),
    signal?: AbortSignal,
  ): Promise<StyleArtifact> {
    return this.operations.updateStyleArtifact(projectRef, input, signal);
  }

  // =============================================================================
  // Dependency Artifact Build Operations
  // =============================================================================

  writeDependencyArtifactAsset(
    artifactId: string,
    attemptCount: number,
    contentHash: string,
    contentType: DependencyArtifactContentType,
    bytes: Uint8Array<ArrayBuffer>,
    signal?: AbortSignal,
  ) {
    return this.operations.writeDependencyArtifactAsset(
      artifactId,
      attemptCount,
      contentHash,
      contentType,
      bytes,
      signal,
    );
  }

  createDependencyArtifactBuildResult(
    artifactId: string,
    attemptCount: number,
    result: DependencyArtifactBuildResultBody,
    signal?: AbortSignal,
  ) {
    return this.operations.createDependencyArtifactBuildResult(
      artifactId,
      attemptCount,
      result,
      signal,
    );
  }

  /** @deprecated Use `client.writeDependencyArtifactAsset(...)`. */
  uploadDependencyArtifactAsset(
    artifactId: string,
    attemptCount: number,
    contentHash: string,
    contentType: DependencyArtifactContentType,
    bytes: Uint8Array<ArrayBuffer>,
    signal?: AbortSignal,
  ): ReturnType<VeryfrontApiClient["writeDependencyArtifactAsset"]> {
    return this.writeDependencyArtifactAsset(
      artifactId,
      attemptCount,
      contentHash,
      contentType,
      bytes,
      signal,
    );
  }

  /** @deprecated Use `client.createDependencyArtifactBuildResult(...)`. */
  reportDependencyArtifactBuildResult(
    artifactId: string,
    attemptCount: number,
    result: DependencyArtifactBuildResultBody,
    signal?: AbortSignal,
  ): ReturnType<VeryfrontApiClient["createDependencyArtifactBuildResult"]> {
    return this.createDependencyArtifactBuildResult(artifactId, attemptCount, result, signal);
  }

  // =============================================================================
  // Release Asset Manifest Operations
  // =============================================================================

  startReleaseAssetManifestBuild(
    version: string,
    projectRef = this.requireProjectSlug(),
    signal?: AbortSignal,
  ) {
    return this.operations.startReleaseAssetManifestBuild(projectRef, version, signal);
  }

  /** Which of the given hashes the project's latest published release assets already include. */
  lookupReleaseAssets(
    version: string,
    contentHashes: readonly string[],
    projectRef = this.requireProjectSlug(),
    signal?: AbortSignal,
  ) {
    return this.operations.lookupReleaseAssets(projectRef, version, contentHashes, signal);
  }

  writeReleaseAsset(
    version: string,
    contentHash: string,
    contentType: string,
    bytes: Uint8Array,
    projectRef = this.requireProjectSlug(),
    signal?: AbortSignal,
  ) {
    return this.operations.writeReleaseAsset(
      projectRef,
      version,
      contentHash,
      contentType,
      bytes,
      signal,
    );
  }

  writeReleaseAssetManifest(
    version: string,
    manifest: unknown,
    projectRef = this.requireProjectSlug(),
    signal?: AbortSignal,
  ) {
    return this.operations.writeReleaseAssetManifest(projectRef, version, manifest, signal);
  }

  updateReleaseAssetManifestState(
    version: string,
    state: "partial" | "failed",
    error?: string,
    projectRef = this.requireProjectSlug(),
    signal?: AbortSignal,
    manifestVersion?: number,
  ) {
    return this.operations.updateReleaseAssetManifestState(
      projectRef,
      version,
      state,
      error,
      signal,
      manifestVersion,
    );
  }

  /** @deprecated Use `client.startReleaseAssetManifestBuild(...)`. */
  beginReleaseAssetManifestBuild(
    version: string,
    projectRef = this.requireProjectSlug(),
    signal?: AbortSignal,
  ): ReturnType<VeryfrontApiClient["startReleaseAssetManifestBuild"]> {
    return this.startReleaseAssetManifestBuild(version, projectRef, signal);
  }

  /** @deprecated Use `client.writeReleaseAsset(...)`. */
  uploadReleaseAsset(
    version: string,
    contentHash: string,
    contentType: string,
    bytes: Uint8Array,
    projectRef = this.requireProjectSlug(),
    signal?: AbortSignal,
  ): ReturnType<VeryfrontApiClient["writeReleaseAsset"]> {
    return this.writeReleaseAsset(version, contentHash, contentType, bytes, projectRef, signal);
  }

  /** @deprecated Use `client.writeReleaseAssetManifest(...)`. */
  putReleaseAssetManifest(
    version: string,
    manifest: unknown,
    projectRef = this.requireProjectSlug(),
    signal?: AbortSignal,
  ): ReturnType<VeryfrontApiClient["writeReleaseAssetManifest"]> {
    return this.writeReleaseAssetManifest(version, manifest, projectRef, signal);
  }

  /** @deprecated Use `client.updateReleaseAssetManifestState(...)`. */
  reportReleaseAssetManifestState(
    version: string,
    state: "partial" | "failed",
    error?: string,
    projectRef = this.requireProjectSlug(),
    signal?: AbortSignal,
    manifestVersion?: number,
  ): ReturnType<VeryfrontApiClient["updateReleaseAssetManifestState"]> {
    return this.updateReleaseAssetManifestState(
      version,
      state,
      error,
      projectRef,
      signal,
      manifestVersion,
    );
  }

  getReleaseAssetManifest(
    version: string,
    projectRef = this.requireProjectSlug(),
    signal?: AbortSignal,
  ) {
    return this.operations.getReleaseAssetManifest(projectRef, version, signal);
  }

  // =============================================================================
  // Adapter Convenience Methods
  // =============================================================================

  async getFileById(entityId: string): Promise<{ path: string; content: string } | null> {
    try {
      const file = await this.getFile(entityId);
      return { path: file.path, content: file.content };
    } catch (error) {
      if (error instanceof VeryfrontError && error.status === 404) return null;
      throw error;
    }
  }

  async searchFiles(
    pattern: string,
    context: FileContext = this.getContext(),
  ): Promise<{ id?: string; path: string }[]> {
    const result = await this.listFiles({ pattern, limit: DEFAULT_SEARCH_LIMIT }, context);
    return result.files.map((f) => ({ id: f.id, path: f.path }));
  }

  /**
   * Search for files matching a pattern and return them with content.
   * Useful for batch-loading files without knowing exact extensions.
   *
   * Example: searchFilesWithContent("components/Button.*") returns all files
   * like Button.tsx, Button.ts, Button.jsx etc. with their content.
   *
   * @param pattern - Glob pattern to match files (e.g., "path/file.*" or "pages/_error.*")
   * @returns Array of files with path and content
   */
  async searchFilesWithContent(
    pattern: string,
    context: FileContext = this.getContext(),
    options: { signal?: AbortSignal } = {},
  ): Promise<Array<{ path: string; content: string }>> {
    throwIfAborted(options.signal);
    const result = await this.listFiles(
      { pattern, limit: DEFAULT_SEARCH_LIMIT, signal: options.signal },
      context,
    );

    const filesWithContent: Array<{ path: string; content: string }> = [];
    const filesNeedingContent: string[] = [];

    for (const file of result.files) {
      if (file.content) {
        filesWithContent.push({ path: file.path, content: file.content });
      } else {
        filesNeedingContent.push(file.path);
      }
    }

    if (filesNeedingContent.length === 0) return filesWithContent;

    const fetched = await Promise.all(
      filesNeedingContent.map(async (path) => {
        try {
          const content = await this.getFileContent(path, { signal: options.signal }, context);
          return { path, content };
        } catch (error) {
          throwIfAborted(options.signal);
          logger.debug("Failed to fetch file content during search", { path, error });
          return null;
        }
      }),
    );

    for (const item of fetched) {
      if (item) filesWithContent.push(item);
    }

    return filesWithContent;
  }

  private listFilesByContext(
    projectRef: string,
    context: FileContext,
    options: ListFilesOptions,
  ): Promise<FileListResult> {
    switch (context.type) {
      case "branch":
        return this.operations.listBranchFiles(projectRef, context.name, options);
      case "environment":
        return this.operations.listEnvironmentFiles(projectRef, context.name, options);
      case "release":
        return this.operations.listReleaseFiles(projectRef, context.version, options);
    }
  }

  /**
   * Resolve a file path without extension by searching for all possible extensions.
   * Returns the first match based on extension priority.
   *
   * @param basePath - Path without extension (e.g., "components/Button")
   * @param extensionPriority - Preferred extension order (default: .tsx, .ts, .jsx, .js, .mdx, .md)
   * @returns The resolved file with content, or null if not found
   */
  async resolveFileWithExtension(
    basePath: string,
    extensionPriority = [".tsx", ".ts", ".jsx", ".js", ".mdx", ".md"],
    context: FileContext = this.getContext(),
    options: { signal?: AbortSignal } = {},
  ): Promise<{ path: string; content: string } | null> {
    const matches = (await this.searchFilesWithContent(`${basePath}.*`, context, options))
      .filter((match) => isNameWithExtension(match.path, basePath));
    if (matches.length === 0) return null;

    matches.sort((a, b) => {
      const extA = extensionPriority.findIndex((ext) => a.path.endsWith(ext));
      const extB = extensionPriority.findIndex((ext) => b.path.endsWith(ext));
      return (extA === -1 ? 99 : extA) - (extB === -1 ? 99 : extB);
    });

    return matches[0] ?? null;
  }

  listPublishedFiles(
    _projectId?: string,
    releaseId?: string,
    environmentName?: string,
    signal?: AbortSignal,
  ) {
    const projectRef = this.requireProjectSlug();

    if (releaseId) {
      return this.operations.listAllReleaseFiles(projectRef, releaseId, {}, signal);
    }

    if (environmentName) {
      return this.operations.listAllEnvironmentFiles(projectRef, environmentName, { signal });
    }

    throw API_CLIENT_ERROR.create({
      detail: "Cannot list published files without releaseId or environmentName",
      status: 400,
    });
  }

  async getPublishedFileContent(
    path: string,
    releaseId?: string,
    environmentName?: string,
    options: GetFileOptions = {},
  ): Promise<string> {
    const projectRef = this.requireProjectSlug();

    if (releaseId) {
      const result = await this.operations.getReleaseFile(projectRef, releaseId, path, options);
      return result.content;
    }

    if (environmentName) {
      const result = await this.operations.getEnvironmentFile(
        projectRef,
        environmentName,
        path,
        options,
      );
      return result.content;
    }

    throw API_CLIENT_ERROR.create({
      detail: "Cannot fetch published file without releaseId or environmentName",
      status: 400,
    });
  }

  getPublishedFileContentBytesWithinLimit(
    path: string,
    maximumBytes: number,
    releaseId?: string,
    environmentName?: string,
    options: GetFileOptions = {},
  ): Promise<Uint8Array> {
    const projectRef = this.requireProjectSlug();
    if (releaseId) {
      return this.operations.getReleaseFileContentBytesWithinLimit(
        projectRef,
        releaseId,
        path,
        maximumBytes,
        options,
      );
    }
    if (environmentName) {
      return this.operations.getEnvironmentFileContentBytesWithinLimit(
        projectRef,
        environmentName,
        path,
        maximumBytes,
        options,
      );
    }
    throw API_CLIENT_ERROR.create({
      detail: "Cannot fetch published file without releaseId or environmentName",
      status: 400,
    });
  }
}

function freezeOverridableMethodPrototype(prototype: VeryfrontApiClient): void {
  for (const key of IntrinsicReflectOwnKeys(prototype)) {
    if (key === "constructor") continue;
    const descriptor = IntrinsicObjectGetOwnPropertyDescriptor(prototype, key);
    if (!descriptor || typeof descriptor.value !== "function") continue;

    const method = descriptor.value;
    IntrinsicObjectDefineProperty(prototype, key, {
      configurable: false,
      enumerable: descriptor.enumerable,
      get: () => method,
      set(this: VeryfrontApiClient, replacement: unknown) {
        if (this === prototype) return;
        IntrinsicObjectDefineProperty(this, key, {
          configurable: true,
          enumerable: descriptor.enumerable,
          value: replacement,
          writable: true,
        });
      },
    });
  }
  IntrinsicObjectFreeze(prototype);
}

freezeOverridableMethodPrototype(VeryfrontApiClient.prototype);
