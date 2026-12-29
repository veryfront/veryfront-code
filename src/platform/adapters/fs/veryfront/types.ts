import type {
  ResolveFileOptions,
  SourceSnapshotFingerprintOptions,
  SourceSnapshotFreshnessOptions,
} from "#veryfront/platform/adapters/base.ts";
import type { Project } from "../../veryfront-api-client/index.ts";
import type { DependencyMetadataHistory } from "../../dependency-metadata-history.ts";
import type { GitHubConfig } from "../github/types.ts";
import type { DirectoryEntry } from "../shared-types.ts";

export type { DirectoryEntry };

export interface FSAdapter {
  readonly symlinkSemantics?: "none";
  readonly projectContextSemantics?: "fixed";
  readFile(path: string, options?: { signal?: AbortSignal }): Promise<Uint8Array | string>;
  readFileBytes?(path: string): Promise<Uint8Array>;
  readonly maxWholeFileReadBytes?: number;
  readFileBytesBounded?(path: string, byteLimit: number): Promise<Uint8Array>;
  readFileBytesWithinLimit?(path: string, byteLimit: number): Promise<Uint8Array>;
  readFileSnapshotWithinLimit?(
    path: string,
    containmentRoot: string,
    byteLimit: number,
  ): Promise<Uint8Array>;
  readTextFile?(path: string, options?: { signal?: AbortSignal }): Promise<string>;
  readOptionalTextFile?(path: string, options?: { signal?: AbortSignal }): Promise<string>;
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<{
    isFile: boolean;
    isDirectory: boolean;
    isSymlink: boolean;
    size: number;
    mtime: Date | null;
  }>;

  readDir?(path: string): AsyncIterable<DirectoryEntry>;
  readdir?(path: string): AsyncIterable<DirectoryEntry> | Promise<DirectoryEntry[]>;

  writeFile?(path: string, content: string): Promise<void>;
  writeFileBytes?(path: string, content: Uint8Array): Promise<void>;
  createFileBytesExclusive?(path: string, content: Uint8Array): Promise<void>;
  rename?(from: string, to: string): Promise<void>;
  mkdir?(path: string, options?: { recursive?: boolean }): Promise<void>;
  remove?(path: string, options?: { recursive?: boolean }): Promise<void>;

  initialize?(): Promise<void>;
  shutdown?(): Promise<void>;

  resolveFile?(basePath: string, options?: ResolveFileOptions): Promise<string | null>;
  refreshSourceSnapshot?(reason?: string): Promise<void>;
  ensureSourceSnapshotFresh?(
    reason?: string,
    options?: SourceSnapshotFreshnessOptions,
  ): Promise<void>;
  /**
   * Contract version for `ensureSourceSnapshotFresh` options. Version 1 means
   * the adapter honors `maxAgeMs`, including zero as an unconditional refresh.
   * Define this as an own, non-accessor data property, for example
   * `readonly sourceSnapshotFreshnessOptionsVersion = 1 as const`.
   * `FSAdapterWrapper` rejects inherited and accessor markers without invoking
   * them, so a strict document render fails closed rather than trusting a
   * dynamically computed capability.
   */
  readonly sourceSnapshotFreshnessOptionsVersion?: 1;
  getSourceSnapshotVersion?(): number | undefined | Promise<number | undefined>;
  getSourceSnapshotFingerprint?(
    options?: SourceSnapshotFingerprintOptions,
  ): string | undefined | Promise<string | undefined>;
  /**
   * Stable name for the source context the snapshot currently targets. See
   * `FileSystemAdapter.getSourceSnapshotIdentity` in
   * `#veryfront/platform/adapters/base.ts` for the contract.
   */
  getSourceSnapshotIdentity?(): string | undefined | Promise<string | undefined>;
  readDependencyMetadataHistory?(signal?: AbortSignal): Promise<DependencyMetadataHistory>;
}

export interface ProjectContextOptions {
  productionMode?: boolean;
  releaseId?: string | null;
  branch?: string | null;
  environmentName?: string | null;
  /**
   * True when the credential belongs to one project run and no later request
   * will carry it. Storage only: it never changes what the credential may read.
   */
  singleUseCredential?: boolean;
  /** Cancels only this caller's wait for eager release initialization. */
  initializationSignal?: AbortSignal;
}

export interface ContextualFSAdapter extends FSAdapter {
  setRequestToken?(token: string): void;
  clearRequestToken?(): void;

  setRequestBranch?(branch: string | null): void;
  getRequestBranch?(): string | null;
  clearRequestBranch?(): void;

  setProductionMode?(enabled: boolean, releaseId?: string | null): void;

  runWithContext?<T>(
    projectSlug: string,
    token: string,
    fn: () => Promise<T>,
    projectId?: string,
    options?: ProjectContextOptions,
  ): Promise<T>;
}

export type ContentSource =
  | { type: "branch"; branch?: string }
  | { type: "environment"; name: string }
  | { type: "domain"; domain: string }
  | { type: "release"; releaseId?: string };

export interface ResolvedContentContext {
  sourceType: "branch" | "environment" | "release";
  projectSlug: string;
  branch?: string;
  environmentName?: string;
  releaseId?: string;
}

export interface StylePregenerationFile {
  path: string;
  content?: string;
}

export interface PreviewStyleArtifactInfo {
  hash: string;
  assetPath: string;
}

export interface StylePregenerationContext {
  projectSlug: string;
  projectDir?: string;
  contentContext: ResolvedContentContext | null;
}

export interface StyleCallbacks {
  pregenerateStyles?: (
    files: StylePregenerationFile[],
    context: StylePregenerationContext,
  ) => Promise<PreviewStyleArtifactInfo | undefined>;
}

export interface FSAdapterConfig {
  type?: "local" | "veryfront-api" | "memory" | "github";
  projectDir?: string;
  veryfront?: {
    apiToken?: string;
    projectSlug?: string;
    projectId?: string;
    apiBaseUrl?: string;
    proxyMode?: boolean;
    contentSource?: ContentSource;
    cache?: {
      enabled?: boolean;
      ttl?: number;
    };
    retry?: {
      /** Retries after the initial request, bounded by `MAX_VERYFRONT_FILESYSTEM_RETRIES`. */
      maxRetries?: number;
      initialDelay?: number;
      maxDelay?: number;
    };
  };
  github?: GitHubConfig;
  invalidationCallbacks?: InvalidationCallbacks;
  styleCallbacks?: StyleCallbacks;
}

export interface VeryfrontFSState {
  initialized: boolean;
  projectDir?: string;
  projectData?: Project;
}

export interface CacheStats {
  cache: {
    size: number;
    memoryUsed: number;
    hits: number;
    misses: number;
    hitRate: number;
  };
  poke?: {
    received: number;
    invalidationsTriggered: number;
    lastPokeTime: number;
    connectionId: string | null;
  };
}

export interface InvalidationProjectContext {
  projectId?: string;
  projectSlug?: string;
  projectDir?: string;
  environment?: "preview" | "production";
  branch?: string | null;
  releaseId?: string | null;
  styleArtifactHash?: string;
  styleAssetPath?: string;
}

export interface InvalidationCallbacks {
  clearSSRModuleCache?: () => void | Promise<void>;
  clearSSRModuleCacheForProject?: (projectId: string) => void | Promise<void>;
  clearRouterDetectionCacheForProject?: (projectId: string) => void | Promise<void>;
  clearProjectDiscoveryCacheForProject?: (projectId: string) => void | Promise<void>;
  clearModulePathCache?: () => void | Promise<void>;
  invalidateModulePaths?: (changedPaths: string[]) => void | Promise<void>;
  clearSnippetCacheForProject?: (projectSlug: string) => void | Promise<void>;
  triggerReload?: (changedPaths?: string[], project?: InvalidationProjectContext) => void;
  clearRendererCacheForProject?: (projectId: string) => void | Promise<void>;
  /** Invalidate project-level CSS cache when source files change */
  clearProjectCSSCache?: (projectSlug: string) => void | Promise<void>;
  /** Clear domain lookup cache to refresh release IDs after publishing */
  clearDomainCache?: () => void;
  /** Evict the current shared proxy adapter after successful invalidation */
  evictCurrentAdapter?: () => void;
  /**
   * Whether a request used the current shared proxy adapter recently. A branch
   * poke skips re-listing the project for an adapter nobody is using, such as
   * one cached for an agent run that already finished.
   */
  isAdapterInUse?: () => boolean;
  /**
   * Whether the API credential the current shared proxy adapter was created
   * for has expired. Such an adapter is evicted on its next poke rather than
   * invalidating caches under a credential the API refuses.
   */
  isCredentialExpired?: () => boolean;
}
