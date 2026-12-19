import { logger as baseLogger } from "#veryfront/utils";
import type { ResolvedContentContext } from "./types.ts";

const logger = baseLogger.component("read-operations");

interface FileListCacheEntry {
  path: string;
  content?: string;
}

export interface FileListMatchResult {
  status: "unavailable" | "missing" | "present_without_content" | "hit";
  fresh: boolean;
  path?: string;
  content?: string;
}

const INDEX_STALENESS_LIMIT_MS = 5 * 60 * 1000; // 5 minutes

export class FileListIndex {
  private index: Map<string, string> | null = null;
  private pathSet: Set<string> | null = null;
  private indexScopeKey: string | null = null;
  private indexSnapshotVersion: number | undefined;
  private indexSourceList: Array<FileListCacheEntry> | null = null;
  private indexBuiltAt = 0;
  private indexFresh = false;
  private readyPromise: Promise<void> | null = null;
  /**
   * Per path, when the last backend read that returned exactly the indexed
   * content started, on the monotonic clock. Held per index object, so the
   * confirmations of an index go with it when it is cleared or rebuilt.
   */
  private readonly contentConfirmedAt = new WeakMap<Map<string, string>, Map<string, number>>();

  constructor(
    private readonly getFileListCache?: (
      cacheKey?: string,
      contentContext?: ResolvedContentContext | null,
    ) => Promise<Array<FileListCacheEntry> | undefined>,
    private readonly getSnapshotVersion?: () => number,
    private readonly isSourceInvalidated?: (
      contentContext?: ResolvedContentContext | null,
    ) => boolean,
    /**
     * Monotonic elapsed time, for the content confirmation window only. That
     * window is a security bound, and a wall clock stepped backward must not
     * widen it.
     */
    readonly elapsedNow: () => number = () => performance.now(),
  ) {}

  setReadyPromise(promise: Promise<void>): void {
    this.readyPromise = promise;
  }

  clear(): void {
    if (!this.index) return;

    const indexedWithContent = this.index.size;
    this.index = null;
    this.pathSet = null;
    this.indexScopeKey = null;
    this.indexSnapshotVersion = undefined;
    this.indexSourceList = null;
    this.indexBuiltAt = 0;
    this.indexFresh = false;
    logger.debug("Cleared file list index", { indexedWithContent });
  }

  private async ensureReady(): Promise<void> {
    if (this.readyPromise !== null) {
      try {
        await this.readyPromise;
      } catch (_) {
        /* expected: file list initialization may fail, will fetch individually */
        logger.debug("File list initialization failed, will fetch individually");
      }
    }
  }

  async lookup(
    normalizedPath: string,
    cacheKey?: string,
    contentContext?: ResolvedContentContext | null,
  ): Promise<string | undefined> {
    const match = await this.match(normalizedPath, cacheKey, contentContext);
    return match.status === "hit" ? match.content : undefined;
  }

  async match(
    normalizedPath: string,
    cacheKey?: string,
    contentContext?: ResolvedContentContext | null,
  ): Promise<FileListMatchResult> {
    await this.ensureReady();

    const snapshot = await this.getOrBuild(cacheKey, contentContext);
    if (!snapshot) {
      logger.debug("No file list cache available");
      return { status: "unavailable", fresh: false };
    }

    if (!snapshot.paths.has(normalizedPath)) {
      logger.debug("Content not in file list index", {
        path: normalizedPath,
        indexSize: snapshot.content.size,
        fresh: snapshot.fresh,
      });
      return { status: "missing", fresh: snapshot.fresh };
    }

    const content = snapshot.content.get(normalizedPath);
    if (content === undefined) {
      logger.debug("File list index contains path without inline content", {
        path: normalizedPath,
        fresh: snapshot.fresh,
      });
      return {
        status: "present_without_content",
        fresh: snapshot.fresh,
        path: normalizedPath,
      };
    }

    logger.debug("FILE_LIST_CACHE_HIT - serving from file list cache", {
      path: normalizedPath,
      contentLength: content.length,
    });

    return {
      status: "hit",
      fresh: snapshot.fresh,
      path: normalizedPath,
      content,
    };
  }

  /**
   * Whether the index already built for this scope can answer from memory.
   *
   * Reads only what an earlier `match` left behind: it never waits for the
   * file list and never refreshes it. Anything short of a fresh index for the
   * same scope and source snapshot answers `false`, so the caller falls back
   * to its normal lookups.
   */
  isFreshFor(cacheKey?: string, contentContext?: ResolvedContentContext | null): boolean {
    if (!this.index || !this.pathSet || !this.indexFresh) return false;
    if (this.indexScopeKey !== (cacheKey ?? null)) return false;
    if (Date.now() - this.indexBuiltAt >= INDEX_STALENESS_LIMIT_MS) return false;
    if (
      this.indexSnapshotVersion === undefined ||
      this.indexSnapshotVersion !== this.getSnapshotVersion?.()
    ) return false;
    return !this.isSourceInvalidated?.(contentContext);
  }

  /** Whether an index built for a different scope is still within its staleness limit. */
  servesAnotherScope(cacheKey?: string): boolean {
    return this.index !== null && this.indexScopeKey !== (cacheKey ?? null) &&
      Date.now() - this.indexBuiltAt < INDEX_STALENESS_LIMIT_MS;
  }

  /** Read the file list and build the index for this scope. */
  async build(cacheKey?: string, contentContext?: ResolvedContentContext | null): Promise<void> {
    await this.ensureReady();
    await this.getOrBuild(cacheKey, contentContext);
  }

  isKnownMissing(
    normalizedPath: string,
    cacheKey?: string,
    contentContext?: ResolvedContentContext | null,
  ): boolean {
    return this.isFreshFor(cacheKey, contentContext) && !this.pathSet!.has(normalizedPath);
  }

  /**
   * Record a backend read that returned `content` for the path.
   *
   * Only a read that returned exactly what the index holds confirms it. When
   * the backend holds other bytes, the listing is behind it, and the path is
   * not answered from memory again until a later read agrees.
   *
   * `startedAt` is when that read began on `elapsedNow`, not when it answered:
   * a revocation or a publish can land while it is in flight, so the window is
   * measured from the earlier moment, as the immutable L1 measures its entries.
   */
  confirmContent(
    normalizedPath: string,
    content: string,
    startedAt: number,
    cacheKey?: string,
  ): void {
    const index = this.index;
    if (!index || this.indexScopeKey !== (cacheKey ?? null)) return;
    const indexed = index.get(normalizedPath);
    if (indexed === undefined) return;

    let confirmedAt = this.contentConfirmedAt.get(index);
    if (indexed !== content) {
      confirmedAt?.delete(normalizedPath);
      return;
    }
    if (!confirmedAt) {
      confirmedAt = new Map();
      this.contentConfirmedAt.set(index, confirmedAt);
    }
    confirmedAt.set(normalizedPath, startedAt);
  }

  /**
   * Inline content the fresh index built for this scope holds for the path.
   *
   * A hit here is served with no backend call, so no server-side
   * authorization happens and a publish seen by another pod stays invisible.
   * Those are the two windows the immutable L1 TTL bounds
   * (`cache/immutable-l1.ts`), and this path shares that bound: `maxAgeMs` is
   * the L1 lifetime in force, and a path is answered only while the last
   * backend read that returned the same content for it, under the same scope,
   * is younger than that. With no such read, or a `maxAgeMs` of zero, the
   * answer is `undefined` and the caller reads through the backend.
   */
  getKnownContent(
    normalizedPath: string,
    maxAgeMs: number,
    cacheKey?: string,
    contentContext?: ResolvedContentContext | null,
  ): string | undefined {
    if (!this.index || !this.isFreshFor(cacheKey, contentContext)) return undefined;
    const startedAt = this.contentConfirmedAt.get(this.index)?.get(normalizedPath);
    if (startedAt === undefined || Number.isNaN(maxAgeMs)) return undefined;
    if (this.elapsedNow() - startedAt >= maxAgeMs) return undefined;
    return this.index.get(normalizedPath);
  }

  async findFirstWithContent(
    normalizedPaths: string[],
    cacheKey?: string,
    contentContext?: ResolvedContentContext | null,
  ): Promise<{ path: string; content: string } | undefined> {
    const match = await this.findFirstMatch(normalizedPaths, cacheKey, contentContext);
    if (match.status !== "hit" || !match.path || match.content === undefined) return undefined;
    return { path: match.path, content: match.content };
  }

  async findFirstMatch(
    normalizedPaths: string[],
    cacheKey?: string,
    contentContext?: ResolvedContentContext | null,
  ): Promise<FileListMatchResult> {
    await this.ensureReady();

    const snapshot = await this.getOrBuild(cacheKey, contentContext);
    if (!snapshot) return { status: "unavailable", fresh: false };

    for (const path of normalizedPaths) {
      if (!snapshot.paths.has(path)) continue;

      const content = snapshot.content.get(path);
      if (content !== undefined) {
        return {
          status: "hit",
          fresh: snapshot.fresh,
          path,
          content,
        };
      }

      return {
        status: "present_without_content",
        fresh: snapshot.fresh,
        path,
      };
    }

    return { status: "missing", fresh: snapshot.fresh };
  }

  private async getOrBuild(
    cacheKey?: string,
    contentContext?: ResolvedContentContext | null,
  ): Promise<
    {
      content: Map<string, string>;
      paths: Set<string>;
      fresh: boolean;
    } | null
  > {
    if (!this.getFileListCache) {
      logger.debug("getOrBuildFileListIndex: no getFileListCache function");
      return null;
    }

    let versionBeforeRead = this.getSnapshotVersion?.();
    let fileList = await this.getFileListCache(cacheKey, contentContext);
    let versionAfterRead = this.getSnapshotVersion?.();
    if (
      versionBeforeRead !== undefined && versionAfterRead !== undefined &&
      versionBeforeRead !== versionAfterRead
    ) {
      logger.debug("getOrBuildFileListIndex: retrying read across snapshot change", {
        versionBeforeRead,
        versionAfterRead,
      });
      versionBeforeRead = versionAfterRead;
      fileList = await this.getFileListCache(cacheKey, contentContext);
      versionAfterRead = this.getSnapshotVersion?.();
      if (versionBeforeRead !== versionAfterRead) return null;
    }
    if (this.isSourceInvalidated?.(contentContext)) {
      logger.debug("getOrBuildFileListIndex: discarding read during source invalidation");
      return null;
    }
    const stableSnapshotVersion = versionBeforeRead === versionAfterRead
      ? versionAfterRead
      : undefined;
    const reusePreviousIndex = () => {
      // Cache entry expired or unavailable. If we already have a built index from a
      // previous successful cache read, keep using it rather than forcing network fetches.
      // The index stays valid until explicitly cleared via clear() (triggered by WebSocket pokes)
      // or until INDEX_STALENESS_LIMIT_MS elapses (safety net for missed pokes).
      if (this.index && this.indexScopeKey === (cacheKey ?? null)) {
        const age = Date.now() - this.indexBuiltAt;
        if (age < INDEX_STALENESS_LIMIT_MS) {
          logger.debug("getOrBuildFileListIndex: cache expired, using existing in-memory index", {
            indexSize: this.index.size,
            indexAgeMs: age,
          });
          this.indexFresh = false;
          return {
            content: this.index,
            paths: this.pathSet ?? new Set<string>(),
            fresh: false,
          };
        }
        logger.debug("getOrBuildFileListIndex: in-memory index too stale, discarding", {
          indexSize: this.index.size,
          indexAgeMs: age,
          staleLimitMs: INDEX_STALENESS_LIMIT_MS,
        });
        this.index = null;
        this.pathSet = null;
        this.indexScopeKey = null;
        this.indexFresh = false;
      }
      logger.debug(
        "[ReadOperations] getOrBuildFileListIndex: getFileListCache returned null/undefined",
      );
      return null;
    };
    if (!fileList) return reusePreviousIndex();

    const currentIndex = this.index;
    const currentPathSet = this.pathSet;
    const matchesCurrentIndex = currentIndex !== null && currentPathSet !== null &&
      (fileList === this.indexSourceList ||
        (fileList.length === currentPathSet.size &&
          fileList.every((file) =>
            currentPathSet.has(file.path) && currentIndex.get(file.path) === file.content
          )));
    if (
      matchesCurrentIndex &&
      this.indexScopeKey === (cacheKey ?? null) &&
      stableSnapshotVersion !== undefined &&
      this.indexSnapshotVersion === stableSnapshotVersion
    ) {
      this.indexFresh = true;
      this.indexBuiltAt = Date.now();
      this.indexSourceList = fileList;
      return { content: currentIndex, paths: currentPathSet, fresh: true };
    }

    const cacheCheckSample = fileList.find((f) => /welcome/i.test(f.path));
    logger.debug("getOrBuildFileListIndex: got file list from cache", {
      fileListSize: fileList.length,
      filesWithContent: fileList.filter((f) => f.content !== undefined).length,
      sampleFilePath: cacheCheckSample?.path,
      sampleContentLength: cacheCheckSample?.content?.length,
    });

    const index = new Map<string, string>();
    const pathSet = new Set<string>();
    for (const file of fileList) {
      pathSet.add(file.path);
      if (file.content !== undefined) index.set(file.path, file.content);
    }

    this.index = index;
    this.pathSet = pathSet;
    this.indexScopeKey = cacheKey ?? null;
    this.indexSnapshotVersion = stableSnapshotVersion;
    this.indexSourceList = fileList;
    this.indexBuiltAt = Date.now();
    this.indexFresh = true;

    const sampleFile = fileList.find((f) => /welcome/i.test(f.path));
    const sampleContent = sampleFile?.content;
    logger.debug("Built file list index", {
      fileListSize: fileList.length,
      indexedWithContent: index.size,
      sampleFilePath: sampleFile?.path,
      sampleContentLength: sampleContent?.length,
    });

    return {
      content: index,
      paths: pathSet,
      fresh: true,
    };
  }
}
