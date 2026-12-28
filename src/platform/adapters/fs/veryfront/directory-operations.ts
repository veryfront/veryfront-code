import {
  drainSharedInitialization,
  isSharedInitializationAborted,
  joinSharedInitialization,
  onSharedInitializationSettled,
  type SharedInitialization,
  startSharedInitialization,
} from "#veryfront/platform/adapters/shared-initialization.ts";
import {
  resolveRequestSignal,
  runWithAmbientAbortSignal,
} from "#veryfront/platform/adapters/veryfront-api-client/ambient-abort.ts";
import { logger as baseLogger } from "#veryfront/utils";
import type { DirectoryEntry, ResolvedContentContext } from "./types.ts";
import type { ProjectFile } from "../../veryfront-api-client/index.ts";
import { VeryfrontOperationsBase } from "./base-operations.ts";
import { buildDirCacheKeyPrefix } from "./cache-keys.ts";
import { loadAllProjectFiles } from "./file-list-access.ts";
import { containsInvalidatedFile, retryAcrossInvalidations } from "./invalidation-state.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { scopeFileOperationToRequestAuthority } from "./request-authority.ts";

const logger = baseLogger.component("directory-operations");

interface DirNode {
  files: Map<string, ProjectFile>;
  dirs: Set<string>;
}

function buildDirectoryTree(allFiles: readonly ProjectFile[]): Map<string, DirNode> {
  const tree = new Map<string, DirNode>();
  tree.set("", { files: new Map(), dirs: new Set() });

  for (const file of allFiles) {
    let normalizedPath = file.path.replace(/^\/+/, "").replace(/(?<!\/)\/+$/, "");

    // Handle paths that end with "/" (like "pages/") - treat as index file
    // The API sometimes returns "pages/" for the root page instead of "pages/index.mdx"
    if (file.path.endsWith("/")) {
      const ext = file.type === "page" ? ".mdx" : ".tsx";
      normalizedPath = `${normalizedPath}/index${ext}`;
      logger.debug("Normalized trailing slash path", {
        original: file.path,
        normalized: normalizedPath,
      });
    }

    const parts = normalizedPath.split("/").filter(Boolean);
    const fileName = parts.pop();
    if (!fileName) continue;

    let currentPath = "";
    for (const part of parts) {
      const parentPath = currentPath;
      currentPath = currentPath ? `${currentPath}/${part}` : part;

      let parentNode = tree.get(parentPath);
      if (!parentNode) {
        parentNode = { files: new Map(), dirs: new Set() };
        tree.set(parentPath, parentNode);
      }

      parentNode.dirs.add(part);

      if (!tree.has(currentPath)) {
        tree.set(currentPath, { files: new Map(), dirs: new Set() });
      }
    }

    const dirPath = parts.join("/");
    let dirNode = tree.get(dirPath);
    if (!dirNode) {
      dirNode = { files: new Map(), dirs: new Set() };
      tree.set(dirPath, dirNode);
    }

    dirNode.files.set(fileName, file);
  }
  return tree;
}

function listEntries(
  tree: Map<string, DirNode>,
  normalizedPath: string,
): DirectoryEntry[] | undefined {
  const node = tree.get(normalizedPath);
  if (!node) return undefined;

  const entries: DirectoryEntry[] = [];

  for (const dirName of node.dirs) {
    entries.push({
      name: dirName,
      path: normalizedPath ? `${normalizedPath}/${dirName}` : dirName,
      isDirectory: true,
      isFile: false,
      isSymlink: false,
    });
  }

  for (const [fileName, file] of node.files) {
    entries.push({
      name: fileName,
      path: file.path,
      isDirectory: false,
      isFile: true,
      isSymlink: false,
    });
  }

  return entries;
}

export class DirectoryOperations extends VeryfrontOperationsBase {
  private dirTree: Map<string, DirNode> | null = null;
  private treeScopeKey: string | null = null;
  private buildingTree: SharedInitialization<Map<string, DirNode>> | null = null;
  private buildingTreeScopeKey: string | null = null;
  private buildingTreeGeneration: number | null = null;
  private treeGeneration = 0;

  readdir(path: string): Promise<DirectoryEntry[]> {
    return withSpan(
      "fs.veryfront.readdir",
      () => {
        const normalizedPath = this.normalizer.normalize(path);
        const ctx = this.contextProvider?.getContentContext();
        return retryAcrossInvalidations(
          () =>
            this.contextProvider?.getPathInvalidationGeneration?.(
              ctx,
              (invalidated) => containsInvalidatedFile([invalidated], normalizedPath),
            ) ?? 0,
          () => this.listDirectory(normalizedPath, ctx),
        );
      },
      { "fs.path": path },
    );
  }

  private async listDirectory(
    normalizedPath: string,
    ctx: ResolvedContentContext | null | undefined,
  ): Promise<DirectoryEntry[]> {
    const scopeKey = scopeFileOperationToRequestAuthority(buildDirCacheKeyPrefix(ctx));
    const cacheKey = `${scopeKey}:${normalizedPath}`;
    const generation = this.treeGeneration;
    const isScopeInvalidated = () =>
      this.contextProvider?.isPersistentCacheInvalidated?.(scopeKey) ?? false;
    // Folders are inferred from files, so a write below this folder can add
    // or remove any of its subfolders.
    const isListingInvalidated = () =>
      containsInvalidatedFile(
        this.contextProvider?.getInvalidatedPaths?.(ctx) ?? [],
        normalizedPath,
      );

    let listingInvalidated = isListingInvalidated();
    const cached = listingInvalidated || isScopeInvalidated()
      ? undefined
      : this.cache.get<DirectoryEntry[]>(cacheKey);
    if (cached) {
      logger.debug("Cache hit (readdir)", { path: normalizedPath });
      return cached;
    }

    let entries: DirectoryEntry[] | undefined;
    if (!listingInvalidated) {
      entries = listEntries(await this.ensureTreeBuilt(ctx), normalizedPath);
      listingInvalidated = isListingInvalidated();
    }
    if (listingInvalidated) {
      const files = await this.getAllFilesRaw(ctx, true);
      entries = listEntries(buildDirectoryTree(files), normalizedPath);
    }
    if (!entries) return [];

    const currentScopeKey = scopeFileOperationToRequestAuthority(
      buildDirCacheKeyPrefix(this.contextProvider?.getContentContext()),
    );
    // Synchronous FileCache.get only reads the local fallback. Distributed
    // listings would be write-only, so use the scoped tree directly there.
    if (
      !this.cache.isDistributed() &&
      generation === this.treeGeneration && currentScopeKey === scopeKey &&
      !isScopeInvalidated() && !listingInvalidated
    ) {
      this.cache.set(cacheKey, entries);
    }

    logger.debug("Listed directory", {
      path: normalizedPath,
      entries: entries.length,
    });

    return entries;
  }

  private async ensureTreeBuilt(
    contentContext: ResolvedContentContext | null | undefined,
  ): Promise<Map<string, DirNode>> {
    const signal = resolveRequestSignal(undefined);
    signal?.throwIfAborted();
    const scopeKey = scopeFileOperationToRequestAuthority(buildDirCacheKeyPrefix(contentContext));
    if (this.buildingTree && isSharedInitializationAborted(this.buildingTree)) {
      await drainSharedInitialization(this.buildingTree, signal);
      return await this.ensureTreeBuilt(contentContext);
    }
    const isScopeInvalidated = () =>
      this.contextProvider?.isPersistentCacheInvalidated?.(scopeKey) ?? false;
    if (this.dirTree && this.treeScopeKey === scopeKey && !isScopeInvalidated()) {
      return this.dirTree;
    }

    if (this.buildingTree) {
      const building = this.buildingTree;
      const buildingScopeKey = this.buildingTreeScopeKey;
      const buildingGeneration = this.buildingTreeGeneration;
      const tree = await joinSharedInitialization(building, signal);
      if (buildingScopeKey === scopeKey && buildingGeneration === this.treeGeneration) return tree;
      return await this.ensureTreeBuilt(contentContext);
    }

    const generation = this.treeGeneration;
    const building = startSharedInitialization((sharedSignal) =>
      runWithAmbientAbortSignal(
        sharedSignal,
        () => this.buildTree(generation, contentContext, scopeKey),
      )
    );
    this.buildingTree = building;
    this.buildingTreeScopeKey = scopeKey;
    this.buildingTreeGeneration = generation;
    onSharedInitializationSettled(building, () => {
      if (this.buildingTree === building) {
        this.buildingTree = null;
        this.buildingTreeScopeKey = null;
        this.buildingTreeGeneration = null;
      }
    });
    return await joinSharedInitialization(building, signal);
  }

  private buildTree(
    generation: number,
    contentContext: ResolvedContentContext | null | undefined,
    scopeKey: string,
  ): Promise<Map<string, DirNode>> {
    return withSpan(
      "fs.veryfront.buildTree",
      async () => {
        const allFiles = await this.getAllFilesRaw(contentContext);
        const tree = buildDirectoryTree(allFiles);

        const currentScopeKey = scopeFileOperationToRequestAuthority(
          buildDirCacheKeyPrefix(this.contextProvider?.getContentContext()),
        );
        const scopeInvalidated = this.contextProvider?.isPersistentCacheInvalidated?.(scopeKey) ??
          false;
        if (
          generation === this.treeGeneration && currentScopeKey === scopeKey && !scopeInvalidated
        ) {
          this.dirTree = tree;
          this.treeScopeKey = scopeKey;
        }
        logger.debug("Tree built", { directories: tree.size });
        return tree;
      },
      { "fs.tree.fileCount": "lazy" },
    );
  }

  clearTree(): void {
    this.treeGeneration += 1;
    this.dirTree = null;
    this.treeScopeKey = null;
  }

  private getAllFilesRaw(
    contentContext: ResolvedContentContext | null | undefined,
    bypassCaches = false,
  ): Promise<ProjectFile[]> {
    return withSpan("fs.veryfront.getAllFilesRaw", () =>
      loadAllProjectFiles({
        client: this.client,
        cache: this.cache,
        contextProvider: this.contextProvider,
        logger,
        operationLabel: "dir",
        contentContext,
        bypassCaches,
      }));
  }
}
