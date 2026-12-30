/**
 * Mdx - Esm Module Loader
 *
 * @module transforms/mdx/esm-module-loader
 */

// Cache exports
export {
  clearESMDiskCache,
  clearMdxEsmCacheNamespace,
  clearModulePathCache,
  invalidateModulePaths,
} from "./cache/index.ts";

// Loader exports
export { loadModuleESM } from "./loader.ts";

// Type exports
export type { ESMLoaderContext, FSAdapter, ModuleFetcherContext } from "./types.ts";

// Utility exports
export { hashString } from "./utils/hash.ts";

// Metadata exports (consolidated from module-loader)
export { extractFrontmatter, extractMetadata, mergeFrontmatter } from "./metadata/index.ts";
export { cleanModuleCode, extractBalancedBlock, parseJsonish } from "./metadata/string-parser.ts";
