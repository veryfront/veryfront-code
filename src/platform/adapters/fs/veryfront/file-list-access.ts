import type { ProjectFile, VeryfrontApiClient } from "../../veryfront-api-client/index.ts";
import { FileCache } from "../cache/file-cache.ts";
import { buildFileCacheKeyPrefix, buildFileListCacheKey } from "./cache-keys.ts";
import { withRetryOnTransient } from "./retry.ts";
import type { ResolvedContentContext } from "./types.ts";
import { currentRequestContext } from "#veryfront/platform/request-context-access.ts";
import { FileSnapshotChangedError } from "../../file-snapshot-error.ts";

export interface ContentContextProvider {
  isProductionMode: () => boolean;
  getReleaseId: () => string | null;
  getContentContext: () => ResolvedContentContext | null;
  getFileList?: (contentContext?: ResolvedContentContext | null) => Promise<
    Array<{
      id?: string;
      path: string;
      content?: string;
      type?: string;
      size?: number;
      updated_at?: string;
    }> | undefined
  >;
  /**
   * When the API last confirmed the listing `getFileList` just returned, as an
   * epoch millisecond timestamp. Matched by array identity, so a listing the
   * provider cannot vouch for -- or one replaced since it was returned --
   * answers `undefined` and earns no absence authority.
   */
  getFileListVerifiedAt?: (files: readonly unknown[]) => number | undefined;
  /** Monotonic time since the verified listing read started, if known. */
  getFileListAgeMs?: (files: readonly unknown[]) => number | undefined;
  /**
   * Start a forced listing read under the current request credential. The
   * returned ticket names the credential's listing key and the snapshot the
   * read started from; `undefined` means the listing cannot be published.
   */
  beginVerifiedFileList?: (
    contentContext: ResolvedContentContext | null | undefined,
  ) => VerifiedFileListTicket | undefined;
  /**
   * Publish a listing fetched under `ticket` as that credential's listing.
   * Resolves `false`, publishing nothing, unless the credential, listing key
   * and snapshot are still the ones the read started from.
   */
  publishVerifiedFileList?: (
    ticket: VerifiedFileListTicket,
    files: ProjectFile[],
  ) => Promise<boolean>;
  hasCachedFileList?: () => Promise<boolean>;
  getSourceSnapshotVersion?: () => number | undefined;
  getSourceSnapshotIdentity?: () => string | undefined;
  isPersistentCacheInvalidated?: (prefix: string) => boolean;
  /**
   * Project paths being invalidated on their own while the rest of the source
   * stays readable. Nothing cached may answer for these files.
   */
  getInvalidatedPaths?: (
    contentContext: ResolvedContentContext | null | undefined,
  ) => readonly string[];
  /** Grows whenever a file that `matches` is invalidated on its own again. */
  getPathInvalidationGeneration?: (
    contentContext: ResolvedContentContext | null | undefined,
    matches: (invalidatedPath: string) => boolean,
  ) => number;
  isReleaseBeingInvalidated?: (releaseId: string) => boolean;
}

/** Opaque handle from `beginVerifiedFileList`; only its issuer can read it. */
export type VerifiedFileListTicket = object;

interface FileListLogger {
  debug(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
}

interface LoadAllProjectFilesOptions {
  client: VeryfrontApiClient;
  cache: FileCache;
  contextProvider?: ContentContextProvider;
  logger: FileListLogger;
  operationLabel: string;
  contentContext?: ResolvedContentContext | null;
  snapshotRetryCount?: number;
  forceRefresh?: boolean;
  /** Read the listing from the API and leave every cached listing untouched. */
  bypassCaches?: boolean;
}

const MAX_SNAPSHOT_RETRIES = 3;

function getSnapshotIdentity(ctx: ResolvedContentContext | null | undefined): string | undefined {
  if (!ctx) return undefined;
  if (ctx.sourceType === "branch") {
    return `branch:${ctx.projectSlug}:${ctx.branch ?? "main"}`;
  }
  if (ctx.sourceType === "environment") {
    return `environment:${ctx.projectSlug}:${ctx.environmentName ?? ""}:${ctx.releaseId ?? ""}`;
  }
  return `release:${ctx.projectSlug}:${ctx.releaseId ?? ""}`;
}

export interface VerifiedProjectFiles {
  files: ProjectFile[];
  /**
   * When the API last confirmed `files`, or 0 when that is unknown (a listing
   * served from a cache that does not record it). Only a known time may open
   * an absence-authority window.
   */
  verifiedAt: number;
}

export async function loadAllProjectFiles(
  options: LoadAllProjectFilesOptions,
): Promise<ProjectFile[]> {
  return (await loadVerifiedProjectFiles(options)).files;
}

export async function loadVerifiedProjectFiles({
  client,
  cache,
  contextProvider,
  logger,
  operationLabel,
  contentContext,
  snapshotRetryCount = 0,
  forceRefresh = false,
  bypassCaches = false,
}: LoadAllProjectFilesOptions): Promise<VerifiedProjectFiles> {
  const snapshotVersion = contextProvider?.getSourceSnapshotVersion?.();
  const cacheStart = performance.now();
  const ctx = contentContext === undefined ? contextProvider?.getContentContext() : contentContext;
  const snapshotIdentity = getSnapshotIdentity(ctx);
  const cacheKeyPrefix = buildFileCacheKeyPrefix(ctx);
  const hasInvalidatedPaths = () => (contextProvider?.getInvalidatedPaths?.(ctx).length ?? 0) > 0;
  const invalidatedPathsAtStart = hasInvalidatedPaths();
  const persistentCacheInvalidated = bypassCaches ||
    (contextProvider?.isPersistentCacheInvalidated?.(cacheKeyPrefix) ?? false);
  // The adapter keys its own listing to the request credential, so a hosted
  // request may reuse it. The fallback key below is shared, so it may not.
  const skipPersistentCache = forceRefresh || !!currentRequestContext()?.token ||
    persistentCacheInvalidated;

  const adapterFiles = !forceRefresh && !persistentCacheInvalidated
    ? await contextProvider?.getFileList?.(ctx)
    : undefined;

  if (adapterFiles) {
    const cacheMs = Math.round(performance.now() - cacheStart);
    logger.debug("getAllFilesRaw - from adapter cache", {
      cacheMs,
      fileCount: adapterFiles.length,
    });
    const verifiedAt = contextProvider?.getFileListVerifiedAt?.(adapterFiles);
    return {
      files: adapterFiles as ProjectFile[],
      verifiedAt: typeof verifiedAt === "number" && Number.isFinite(verifiedAt)
        ? Math.min(verifiedAt, Date.now())
        : 0,
    };
  }

  const cacheKey = buildFileListCacheKey(ctx);

  if (skipPersistentCache) {
    logger.debug("getAllFilesRaw - skipping persistent cache", {
      cacheKey,
      cacheKeyPrefix,
    });
  }

  const cached = skipPersistentCache ? undefined : await cache.getAsync<ProjectFile[]>(cacheKey);
  const cacheMs = Math.round(performance.now() - cacheStart);

  if (cached) {
    logger.debug("getAllFilesRaw - fallback cache HIT", {
      cacheKey,
      cacheMs,
      fileCount: cached.length,
    });
    // The fallback cache does not record when its listing was fetched.
    return { files: cached, verifiedAt: 0 };
  }

  logger.warn("getAllFilesRaw - cache MISS, fetching from API", {
    cacheKey,
    cacheMs,
  });

  const isPublished = ctx?.sourceType !== "branch";
  logger.debug("Fetching files from API", {
    sourceType: ctx?.sourceType,
    cacheKey,
  });

  // A forced read may become its own credential's listing once it is known
  // to be current; the ticket pins the credential and snapshot it started at.
  const publication = forceRefresh ? contextProvider?.beginVerifiedFileList?.(ctx) : undefined;
  // Date the listing by when the request started, never by when it returned.
  const fetchStartedAt = Date.now();
  const files = await withRetryOnTransient(
    () =>
      isPublished
        ? client.listPublishedFiles(
          undefined,
          ctx?.releaseId ?? undefined,
          ctx?.environmentName ?? undefined,
        )
        : client.listAllFiles({}, {
          type: "branch",
          name: ctx?.branch ?? "main",
        }),
    `getAllFilesRaw (${operationLabel})`,
  );

  const currentSnapshotVersion = contextProvider?.getSourceSnapshotVersion?.();
  const currentSnapshotIdentity = contextProvider?.getSourceSnapshotIdentity?.();
  const snapshotChanged = snapshotVersion !== undefined && currentSnapshotVersion !== undefined &&
    snapshotVersion !== currentSnapshotVersion &&
    (snapshotIdentity === undefined || currentSnapshotIdentity === undefined ||
      snapshotIdentity === currentSnapshotIdentity);
  const invalidated = contextProvider?.isPersistentCacheInvalidated?.(cacheKeyPrefix) ?? false;
  const invalidatedDuringFetch = (forceRefresh || !skipPersistentCache) && invalidated;
  if (snapshotChanged || invalidatedDuringFetch) {
    logger.debug("getAllFilesRaw - discarding fallback fetch across snapshot change", {
      cacheKey,
      snapshotVersion,
      currentSnapshotVersion,
      invalidated,
    });
    if (snapshotRetryCount < MAX_SNAPSHOT_RETRIES) {
      return await loadVerifiedProjectFiles({
        client,
        cache,
        contextProvider,
        logger,
        operationLabel,
        contentContext: ctx,
        snapshotRetryCount: snapshotRetryCount + 1,
        forceRefresh,
        bypassCaches,
      });
    }
    if (forceRefresh) {
      throw new FileSnapshotChangedError("File listing changed during authority refresh");
    }
    logger.warn("getAllFilesRaw - snapshot kept changing, returning uncached API result", {
      cacheKey,
      snapshotRetryCount,
    });
    return { files, verifiedAt: 0 };
  }

  // This listing may predate a file that is being invalidated on its own.
  if (!skipPersistentCache && !invalidatedPathsAtStart && !hasInvalidatedPaths()) {
    cache.set(cacheKey, files);
  }
  if (publication !== undefined) {
    // Without this, the refreshing credential's reads and directory listings
    // keep answering from the listing this refresh just superseded.
    await contextProvider?.publishVerifiedFileList?.(publication, files);
  }
  return { files, verifiedAt: fetchStartedAt };
}
