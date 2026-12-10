import { rendererLogger } from "#veryfront/utils";
import {
  type BundleCode,
  type BundleMetadata,
  computeCodeHash,
  computeHash,
  getBundleManifestStore,
} from "#veryfront/utils";
import { getBundleManifestTTL } from "#veryfront/utils/bundle-manifest-init.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import type { MdxBundle } from "#veryfront/types";
import { extractHttpBundlePaths } from "#veryfront/modules/react-loader/ssr-module-loader/http-bundle-helpers.ts";
import { ensureHttpBundlesExist } from "../esm/http-cache.ts";
import { getHttpBundleCacheDir } from "#veryfront/utils/cache-dir.ts";

const logger = rendererLogger.component("mdx-cache");

export interface MDXCompilationResult extends MdxBundle {
  headings?: Array<{ id: string; text: string; level: number }>;
  nodeMap?: Map<number, unknown>;
}

export interface MDXCacheAdapterOptions {
  config: VeryfrontConfig;
  mode: "development" | "production";
}

export class MDXCacheAdapter {
  private config: VeryfrontConfig;
  private mode: "development" | "production";

  // Use getter to always get current store (important for tests that swap stores)
  private get manifestStore() {
    return getBundleManifestStore();
  }

  constructor(options: MDXCacheAdapterOptions) {
    this.config = options.config;
    this.mode = options.mode;
  }

  // Bump the version whenever compiled output for the same source changes,
  // so entries written by an older compiler are not served. v3: MDX bodies
  // declare a `frontmatter` binding, and the key covers the frontmatter
  // seeded into it.
  private getCacheKey(contentHash: string): string {
    return `mdx:v3:${this.mode}:${contentHash}`;
  }

  private getTTL(): number | undefined {
    return getBundleManifestTTL(this.config, this.mode);
  }

  /**
   * Hash the inputs that determine the compiled body: the source and the
   * frontmatter seeded into the compile. The compiled body embeds that
   * frontmatter, so the same source compiled with different frontmatter must
   * not share an entry.
   */
  computeHash(content: string, frontmatter?: Record<string, unknown>): Promise<string> {
    return computeHash(JSON.stringify([content, frontmatter ?? {}]));
  }

  async getCachedBundle(
    content: string,
    frontmatter?: Record<string, unknown>,
    filePath?: string,
  ): Promise<MDXCompilationResult | undefined> {
    try {
      const contentHash = await this.computeHash(content, frontmatter);
      const cacheKey = this.getCacheKey(contentHash);

      const metadata = await this.manifestStore.getBundleMetadata(cacheKey);
      if (!metadata) return undefined;

      const bundleCode = await this.manifestStore.getBundleCode(metadata.codeHash);
      if (!bundleCode) {
        logger.debug("Metadata found but code missing", {
          filePath,
          codeHash: metadata.codeHash,
        });
        return undefined;
      }

      // Validate HTTP bundle dependencies before returning cached bundle.
      // If any bundles can't be recovered from Redis, invalidate this cache entry
      // and return undefined to trigger recompilation with fresh bundles.
      const httpBundles = extractHttpBundlePaths(bundleCode.code);
      if (httpBundles.length > 0) {
        const cacheDir = getHttpBundleCacheDir();
        const failedHashes = await ensureHttpBundlesExist(httpBundles, cacheDir);

        if (failedHashes.length > 0) {
          logger.warn("HTTP bundle deps missing, invalidating cached MDX", {
            filePath,
            cacheKey,
            failedHashes,
            totalBundles: httpBundles.length,
            hint: "Will recompile MDX with fresh HTTP bundles",
          });

          // Invalidate the cached bundle so future requests also recompile
          await this.manifestStore.deleteBundle(cacheKey);
          return undefined;
        }
      }

      logger.debug("Cache hit for MDX compilation", {
        filePath,
        codeHash: metadata.codeHash,
        size: metadata.size,
      });

      return {
        compiledCode: bundleCode.code,
        frontmatter: (frontmatter ?? {}) as Record<string, string | number | boolean | string[]>,
        headings: (metadata.meta?.headings as Array<{ id: string; text: string; level: number }>) ??
          [],
        nodeMap: new Map(),
      };
    } catch (error) {
      logger.warn("Failed to retrieve cached bundle", { error, filePath });
      return undefined;
    }
  }

  /**
   * Store a compiled bundle. Pass the same `frontmatter` that was seeded into
   * the compile, and that {@link getCachedBundle} will be called with.
   */
  async setCachedBundle(
    content: string,
    bundle: MDXCompilationResult,
    filePath?: string,
    frontmatter?: Record<string, unknown>,
  ): Promise<void> {
    if (!bundle.compiledCode) {
      logger.debug("No compiled code to cache", { filePath });
      return;
    }

    try {
      const contentHash = await this.computeHash(content, frontmatter);
      const cacheKey = this.getCacheKey(contentHash);

      const bundleCode: BundleCode = { code: bundle.compiledCode };
      const codeHash = await computeCodeHash(bundleCode);
      const size = new TextEncoder().encode(bundle.compiledCode).length;

      const { version: reactVersion } = await import("react");

      const metadata: BundleMetadata = {
        hash: contentHash,
        codeHash,
        size,
        compiledAt: Date.now(),
        source: filePath ?? "unknown",
        mode: this.mode,
        meta: {
          type: "mdx",
          reactVersion,
          headings: bundle.headings ?? [],
        },
      };

      const ttl = this.getTTL();

      await this.manifestStore.setBundleCode(codeHash, bundleCode, ttl);
      await this.manifestStore.setBundleMetadata(cacheKey, metadata, ttl);

      logger.debug("Cached compiled MDX", {
        filePath,
        cacheKey,
        codeHash,
        size,
        ttl,
      });
    } catch (error) {
      logger.warn("Failed to cache bundle", { error, filePath });
    }
  }

  async invalidateBundle(content: string, frontmatter?: Record<string, unknown>): Promise<void> {
    try {
      const contentHash = await this.computeHash(content, frontmatter);
      const cacheKey = this.getCacheKey(contentHash);

      await this.manifestStore.deleteBundle(cacheKey);
      logger.debug("Invalidated cached bundle", { cacheKey });
    } catch (error) {
      logger.debug("Failed to invalidate bundle", { error });
    }
  }

  async invalidateSource(source: string): Promise<number> {
    try {
      const count = await this.manifestStore.invalidateSource(source);
      logger.debug("Invalidated bundles for source", { source, count });
      return count;
    } catch (error) {
      logger.debug("Failed to invalidate source", { error, source });
      return 0;
    }
  }

  async clearAll(): Promise<void> {
    try {
      await this.manifestStore.clear();
      logger.debug("Cleared all cached bundles");
    } catch (error) {
      logger.debug("Failed to clear cache", { error });
    }
  }

  async getStats(): Promise<{
    totalBundles: number;
    totalSize: number;
    oldestBundle?: number;
    newestBundle?: number;
  }> {
    try {
      return await this.manifestStore.getStats();
    } catch (error) {
      logger.debug("Failed to get stats", { error });
      return { totalBundles: 0, totalSize: 0 };
    }
  }
}
