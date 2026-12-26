/**
 * HttpBundleCache wrapper for type-safe distributed cache operations.
 *
 * This wrapper enforces the transformation gateway pattern:
 * - All code stored in Redis is tokenized (PortableModuleCode)
 * - All code retrieved from Redis is detokenized (LocalModuleCode)
 *
 * By centralizing cache operations here, we eliminate the class of bugs
 * where code paths forget to tokenize/detokenize.
 *
 * @module transforms/esm/http-cache-wrapper
 */

import { join } from "#veryfront/compat/path/index.ts";
import { exists } from "#veryfront/platform/compat/fs.ts";
import { isValidHttpBundleHash } from "./http-bundle-file.ts";
import { gunzipSync } from "node:zlib";
import { rendererLogger } from "#veryfront/utils";
import { VERSION } from "#veryfront/utils/version.ts";
import { getCacheBaseDir } from "#veryfront/utils/cache-dir.ts";
import { CacheBackends, createDistributedCacheAccessor } from "#veryfront/cache/backend.ts";
import type { CacheBackend } from "#veryfront/cache/types.ts";
import { HTTP_MODULE_DISTRIBUTED_TTL_SEC } from "#veryfront/utils/constants/cache.ts";
import {
  brand,
  type BundleHash,
  type DecodeResult,
  type LocalModuleCode,
  type NormalizedUrl,
  type PortableModuleCode,
  unbrand,
} from "./http-cache-types.ts";
import {
  assertLocal,
  assertPortable,
  CACHE_DIR_TOKEN,
  VeryfrontError,
} from "./http-cache-invariants.ts";
import { looksLikeHtmlContent as looksLikeHtml } from "./html-content.ts";
import { fingerprintImportMap, type HttpCacheIdentityMetadata } from "./http-cache-helpers.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import type { ImportMapConfig } from "#veryfront/modules/import-map/types.ts";
import {
  canonicalizeServerExternalPackages,
  hasUniqueServerExternalPackages,
  isValidServerExternalPackageName,
  MAX_SERVER_EXTERNAL_PACKAGE_COUNT,
} from "#veryfront/config/server-external-packages.ts";
import {
  enqueueDistributedWrites,
  readDistributedKey,
  readDistributedKeys,
  readDistributedKeysDirect,
  settleDistributedWritesBeforeDelete,
} from "./http-cache-batcher.ts";

/** Maximum number of keys per batch request to distributed cache API */
const BATCH_FETCH_CHUNK_SIZE = 100;

const logger = rendererLogger.component("http-cache-wrapper");

/** Lazy-loaded distributed cache backend for cross-pod sharing */
const getDistributedCache = createDistributedCacheAccessor(
  () => CacheBackends.httpModule(),
  "HTTP-CACHE-WRAPPER",
);

let testDistributedCacheAccessor: (() => Promise<CacheBackend | null>) | null = null;
let testDistributedCacheFallbackAccessor: (() => Promise<CacheBackend | null>) | null = null;

function resolveDistributedCache(): Promise<CacheBackend | null> {
  if (testDistributedCacheAccessor) return testDistributedCacheAccessor();
  if (testDistributedCacheFallbackAccessor) return testDistributedCacheFallbackAccessor();
  return getDistributedCache();
}

function parseStringRecord(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.some(([, entry]) => typeof entry !== "string")) return undefined;
  return Object.fromEntries(entries) as Record<string, string>;
}

function parseImportMap(value: unknown): ImportMapConfig | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rawImportMap = value as Record<string, unknown>;
  const imports = parseStringRecord(rawImportMap.imports);
  if (rawImportMap.imports !== undefined && imports === undefined) return null;

  let scopes: Record<string, Record<string, string>> | undefined;
  if (rawImportMap.scopes !== undefined) {
    if (
      !rawImportMap.scopes || typeof rawImportMap.scopes !== "object" ||
      Array.isArray(rawImportMap.scopes)
    ) return null;
    scopes = {};
    for (const [scope, rawScopedImports] of Object.entries(rawImportMap.scopes)) {
      const scopedImports = parseStringRecord(rawScopedImports);
      if (!scopedImports) return null;
      scopes[scope] = scopedImports;
    }
  }

  return { imports, scopes };
}

interface HttpCacheIdentityReference {
  url: string;
  reactVersion?: string;
  serverExternalPackages?: readonly string[];
  localReact?: boolean;
  importMapFingerprint: string;
}

function parseServerExternalPackages(value: unknown): readonly string[] | null | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) || value.length === 0 ||
    value.length > MAX_SERVER_EXTERNAL_PACKAGE_COUNT
  ) return null;
  const packages = value as unknown[];
  for (let index = 0; index < packages.length; index++) {
    const entry = packages[index];
    if (typeof entry !== "string" || !isValidServerExternalPackageName(entry)) return null;
  }
  if (!hasUniqueServerExternalPackages(packages as string[])) return null;
  return canonicalizeServerExternalPackages(packages as string[]);
}

function parseIdentityImportMap(
  parsed: Record<string, unknown>,
  serverExternalPackages: readonly string[] | undefined,
): HttpCacheIdentityMetadata | HttpCacheIdentityReference | null {
  // Backward compatibility for v2 records written before import maps were shared.
  if (parsed.importMap !== undefined) {
    const importMap = parseImportMap(parsed.importMap);
    return importMap
      ? {
        url: parsed.url as string,
        reactVersion: parsed.reactVersion as string | undefined,
        ...(parsed.localReact === true ? { localReact: true } : {}),
        ...(serverExternalPackages ? { serverExternalPackages } : {}),
        importMap,
      }
      : null;
  }

  if (typeof parsed.importMapFingerprint !== "string") return null;
  return {
    url: parsed.url as string,
    reactVersion: parsed.reactVersion as string | undefined,
    ...(parsed.localReact === true ? { localReact: true } : {}),
    ...(serverExternalPackages ? { serverExternalPackages } : {}),
    importMapFingerprint: parsed.importMapFingerprint,
  };
}

function parseIdentityMetadata(
  value: string,
): HttpCacheIdentityMetadata | HttpCacheIdentityReference | null {
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.url !== "string") return null;
    if (parsed.reactVersion !== undefined && typeof parsed.reactVersion !== "string") return null;
    if (parsed.localReact !== undefined && typeof parsed.localReact !== "boolean") return null;
    const serverExternalPackages = parseServerExternalPackages(parsed.serverExternalPackages);
    if (serverExternalPackages === null) return null;

    return parseIdentityImportMap(parsed, serverExternalPackages);
  } catch {
    return null;
  }
}

/** Rewrite identity and original URL used to recover a bundle by hash. */
export interface BundleRecoveryIdentity {
  metadata: HttpCacheIdentityMetadata | null;
  originalUrl: string | null;
}

/** Parse a shared import map and accept it only when it matches its fingerprint. */
async function parseVerifiedImportMap(
  raw: string | null,
  fingerprint: string,
): Promise<ImportMapConfig | null> {
  if (!raw) return null;
  let importMapValue: unknown;
  try {
    importMapValue = JSON.parse(raw);
  } catch {
    return null;
  }
  const importMap = parseImportMap(importMapValue);
  if (!importMap) return null;
  if (await fingerprintImportMap(importMap) !== fingerprint) return null;
  return importMap;
}

type ParsedIdentity = HttpCacheIdentityMetadata | HttpCacheIdentityReference | null;

/** Read and parse the identity record of every hash in batches. */
async function readIdentityReferences(
  distributed: CacheBackend,
  hashes: readonly string[],
): Promise<Map<string, ParsedIdentity>> {
  const raw = await readBatch(distributed, hashes.map((hash) => distributedKey("identity", hash)));
  return new Map(
    hashes.map((hash) => {
      const value = raw.get(distributedKey("identity", hash));
      return [hash, value ? parseIdentityMetadata(value) : null] as const;
    }),
  );
}

/** Read each shared import map referenced by `identities` once. */
async function readVerifiedImportMaps(
  distributed: CacheBackend,
  identities: Iterable<ParsedIdentity>,
): Promise<Map<string, ImportMapConfig>> {
  const fingerprints = new Set<string>();
  for (const parsed of identities) {
    if (parsed && !("importMap" in parsed)) fingerprints.add(parsed.importMapFingerprint);
  }
  const raw = await readBatch(
    distributed,
    Array.from(fingerprints, (fingerprint) => distributedKey("import-map", fingerprint)),
  );
  const importMaps = new Map<string, ImportMapConfig>();
  for (const fingerprint of fingerprints) {
    const importMap = await parseVerifiedImportMap(
      raw.get(distributedKey("import-map", fingerprint)) ?? null,
      fingerprint,
    );
    if (importMap) importMaps.set(fingerprint, importMap);
  }
  return importMaps;
}

/** Complete an identity reference with its shared import map, when available. */
function resolveIdentityReference(
  parsed: ParsedIdentity,
  importMaps: ReadonlyMap<string, ImportMapConfig>,
): HttpCacheIdentityMetadata | null {
  if (!parsed) return null;
  if ("importMap" in parsed) return parsed;
  const importMap = importMaps.get(parsed.importMapFingerprint);
  return importMap ? { ...parsed, importMap } : null;
}

/**
 * Read many keys in chunks, using the backend batch read when it has one.
 * A failed read leaves its keys out, like a missing entry.
 */
async function readBatch(
  distributed: CacheBackend,
  keys: readonly string[],
): Promise<Map<string, string>> {
  const values = new Map<string, string>();
  for (
    const [key, value] of await readDistributedKeysDirect(distributed, keys, BATCH_FETCH_CHUNK_SIZE)
  ) {
    if (value) values.set(key, value);
  }
  return values;
}

export function __setDistributedCacheAccessorForTests(
  accessor: (() => Promise<CacheBackend | null>) | null,
): void {
  testDistributedCacheAccessor = accessor;
}

/** Set the distributed cache fallback used when a test has no explicit backend. */
export function __setDistributedCacheFallbackForTests(
  accessor: (() => Promise<CacheBackend | null>) | null,
): () => void {
  if (getHostEnv("DENO_TESTING") !== "1") {
    throw new Error("The distributed cache test fallback requires DENO_TESTING=1");
  }
  const previous = testDistributedCacheFallbackAccessor;
  testDistributedCacheFallbackAccessor = accessor;
  return () => {
    if (testDistributedCacheFallbackAccessor === accessor) {
      testDistributedCacheFallbackAccessor = previous;
    }
  };
}

export async function initializeHttpModuleDistributedCache(): Promise<boolean> {
  const distributed = await resolveDistributedCache();
  if (!distributed) return false;

  logger.info("Initialized distributed cache backend", { backend: distributed.type });
  return true;
}

/**
 * Generate versioned cache key for HTTP bundles.
 * Format: {VERSION}:{prefix}:{hash}
 */
function distributedKey(prefix: string, hash: string | BundleHash): string {
  const hashStr = typeof hash === "string" ? hash : unbrand(hash);
  return `${VERSION}:${prefix}:${hashStr}`;
}

/**
 * Tokenize local code paths to portable format.
 * Replaces absolute cache directory paths with __VF_CACHE_DIR__ tokens.
 *
 * Uses aggressive tokenization to handle paths from ANY environment,
 * not just the current machine. This is critical for cross-pod cache sharing.
 */
function tokenize(code: LocalModuleCode): PortableModuleCode {
  const cacheDir = getCacheBaseDir();
  const normalized = cacheDir.endsWith("/") ? cacheDir.slice(0, -1) : cacheDir;
  let codeStr: string = unbrand(code);

  // First, tokenize current environment's paths (fast path)
  codeStr = codeStr.replaceAll(`file://${normalized}`, `file://${CACHE_DIR_TOKEN}`);

  // Then, aggressively tokenize ANY veryfront cache paths from other environments
  // This handles code that may contain paths from different machines (e.g., build server)
  codeStr = codeStr.replace(
    /file:\/\/([^"'\s]*?)\/veryfront-http-bundle\//g,
    `file://${CACHE_DIR_TOKEN}/veryfront-http-bundle/`,
  );
  codeStr = codeStr.replace(
    /file:\/\/([^"'\s]*?)\/veryfront-mdx-esm\//g,
    `file://${CACHE_DIR_TOKEN}/veryfront-mdx-esm/`,
  );

  return brand<PortableModuleCode>(codeStr);
}

/**
 * Detokenize portable code to local format.
 * Replaces __VF_CACHE_DIR__ tokens with actual cache directory paths.
 */
function detokenize(code: PortableModuleCode | string): LocalModuleCode {
  const cacheDir = getCacheBaseDir();
  const normalized = cacheDir.endsWith("/") ? cacheDir.slice(0, -1) : cacheDir;
  const codeStr = typeof code === "string" ? code : unbrand(code);
  const result = codeStr.replaceAll(`file://${CACHE_DIR_TOKEN}`, `file://${normalized}`);
  return brand<LocalModuleCode>(result);
}

function compressedCachePayload(content: string): string | null {
  if (content.startsWith("gz:")) return content.slice(3);
  if (content.startsWith("gzip:")) return content.slice(5);
  return null;
}

/**
 * Decode potentially gzip-compressed cache content.
 */
function decodeGzip(content: string): DecodeResult {
  const base64Data = compressedCachePayload(content);

  if (!base64Data) {
    return { code: content, wasGzipped: false, decodeFailed: false };
  }

  try {
    const binaryString = atob(base64Data);
    const bytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i++) {
      bytes[i] = binaryString.codePointAt(i)!;
    }

    const decompressed = gunzipSync(bytes);
    return {
      code: new TextDecoder().decode(decompressed),
      wasGzipped: true,
      decodeFailed: false,
    };
  } catch (error) {
    logger.debug("Failed to decode gzip content", { error });
    return { code: content, wasGzipped: false, decodeFailed: true };
  }
}

/**
 * Result of getting code from distributed cache.
 */
interface GetCodeResult {
  hints?: string[];
  /** The local module code (detokenized), or null if not found/invalid */
  code: LocalModuleCode | null;
  /** Whether the content was gzip-compressed in cache */
  wasGzipped: boolean;
  /** Reason for null result, if applicable */
  failReason?: "not_found" | "gzip_decode_failed" | "html_content" | "error";
}

// Hints can only schedule a bounded read. They never authorize a file write.
function parseHints(value: string | null | undefined): string[] {
  if (!value || value.length > BATCH_FETCH_CHUNK_SIZE * 65) return [];
  const hashes = value.split(":");
  return hashes.length <= BATCH_FETCH_CHUNK_SIZE && hashes.every(isValidHttpBundleHash)
    ? hashes
    : [];
}

function graphEntry(hash: string, hints: string[], ttl: number) {
  return {
    key: distributedKey("graph", hash),
    value: hints.slice(0, BATCH_FETCH_CHUNK_SIZE).join(":"),
    ttl,
  };
}

function collectHints(
  hints: Set<string>,
  codes: ReadonlyMap<string, LocalModuleCode>,
  values: ReadonlyMap<string, string | null>,
): void {
  for (const hash of codes.keys()) {
    for (const child of parseHints(values.get(distributedKey("graph", hash)))) {
      if (hints.size >= BATCH_FETCH_CHUNK_SIZE) return;
      if (!codes.has(child)) hints.add(child);
    }
  }
}

function appendRecoveredBatchCodes(
  chunkResults: ReadonlyMap<string, string | null>,
  keyToHash: Map<string | undefined, string>,
  results: Map<string, LocalModuleCode>,
): void {
  for (const [key, rawCode] of chunkResults) {
    if (!rawCode) continue;

    const hash = keyToHash.get(key);
    if (!hash) continue;

    const decoded = decodeGzip(rawCode);
    if (decoded.decodeFailed || looksLikeHtml(decoded.code)) continue;

    // CRITICAL: Always detokenize before returning
    const localCode = detokenize(decoded.code);

    try {
      assertLocal(localCode);
      results.set(hash, localCode);
    } catch {
      /* expected: detokenization may be incomplete for some items */
      logger.warn("Batch item failed assertion", { hash });
    }
  }
}

/**
 * HttpBundleCache provides type-safe access to the distributed cache.
 *
 * All methods enforce the transformation gateway:
 * - get*() methods ALWAYS detokenize before returning
 * - set*() methods ALWAYS tokenize before storing
 *
 * This class is the ONLY authorized way to interact with distributed cache
 * for HTTP bundle code.
 */
class HttpBundleCache {
  /**
   * Get module code from distributed cache by hash.
   * ALWAYS returns LocalModuleCode (detokenized) or null.
   *
   * @param hash - Bundle hash to look up
   * @returns Result containing local code or failure reason
   */
  async getCodeByHash(hash: BundleHash | string): Promise<GetCodeResult> {
    const distributed = await resolveDistributedCache();
    if (!distributed) {
      return { code: null, wasGzipped: false, failReason: "not_found" };
    }

    const hashStr = typeof hash === "string" ? hash : unbrand(hash);

    try {
      const rawCode = await readDistributedKey(distributed, distributedKey("code", hashStr));
      if (!rawCode) {
        return { code: null, wasGzipped: false, failReason: "not_found" };
      }

      const decoded = decodeGzip(rawCode);
      if (decoded.decodeFailed) {
        logger.warn("Gzip decode failed", { hash: hashStr });
        return { code: null, wasGzipped: false, failReason: "gzip_decode_failed" };
      }

      if (looksLikeHtml(decoded.code)) {
        logger.warn("Cache contains HTML not JS", { hash: hashStr });
        return { code: null, wasGzipped: decoded.wasGzipped, failReason: "html_content" };
      }

      // CRITICAL: Always detokenize before returning
      const localCode = detokenize(decoded.code);

      // Validate invariant in development (can be disabled in production for performance)
      try {
        assertLocal(localCode);
      } catch (e) {
        logger.error("Detokenization incomplete", {
          hash: hashStr,
          error: e,
        });
        throw e;
      }

      return { code: localCode, wasGzipped: decoded.wasGzipped };
    } catch (error) {
      if (error instanceof VeryfrontError && error.slug === "cache-invariant-violation") {
        throw error;
      }
      logger.debug("Get code failed", { hash: hashStr, error });
      return { code: null, wasGzipped: false, failReason: "error" };
    }
  }

  /**
   * Get module code from distributed cache by URL key.
   * ALWAYS returns LocalModuleCode (detokenized) or null.
   *
   * @param hash - Bundle hash (used with "url" prefix)
   * @returns Result containing local code or failure reason
   */
  async getCodeByUrl(hash: BundleHash | string, withGraph = false): Promise<GetCodeResult> {
    const distributed = await resolveDistributedCache();
    if (!distributed) {
      return { code: null, wasGzipped: false, failReason: "not_found" };
    }

    const hashStr = typeof hash === "string" ? hash : unbrand(hash);

    try {
      const key = distributedKey("url", hashStr);
      const graphKey = distributedKey("graph", hashStr);
      const values = await readDistributedKeys(
        distributed,
        withGraph && distributed.getBatch ? [key, graphKey] : [key],
      );
      const rawCode = values.get(key);
      if (!rawCode) {
        return { code: null, wasGzipped: false, failReason: "not_found" };
      }

      const decoded = decodeGzip(rawCode);
      if (decoded.decodeFailed) {
        return { code: null, wasGzipped: false, failReason: "gzip_decode_failed" };
      }

      if (looksLikeHtml(decoded.code)) {
        return { code: null, wasGzipped: decoded.wasGzipped, failReason: "html_content" };
      }

      // CRITICAL: Always detokenize before returning
      const localCode = detokenize(decoded.code);
      assertLocal(localCode);

      return {
        code: localCode,
        wasGzipped: decoded.wasGzipped,
        hints: parseHints(values.get(graphKey)),
      };
    } catch (error) {
      if (error instanceof VeryfrontError && error.slug === "cache-invariant-violation") {
        throw error;
      }
      logger.debug("Get code by URL failed", { hash: hashStr, error });
      return { code: null, wasGzipped: false, failReason: "error" };
    }
  }

  /**
   * Store module code in distributed cache.
   * ALWAYS tokenizes LocalModuleCode before storing.
   *
   * The writes are queued and sent in batches after this returns, so a render
   * never waits on the distributed cache. A failed write is logged and dropped.
   *
   * @param hash - Bundle hash
   * @param code - Local module code to store
   * @param url - Original URL for reverse lookup
   * @param ttl - TTL in seconds (defaults to HTTP_MODULE_DISTRIBUTED_TTL_SEC)
   */
  async setCode(
    hash: BundleHash | string,
    code: LocalModuleCode,
    url: NormalizedUrl | string,
    ttl: number = HTTP_MODULE_DISTRIBUTED_TTL_SEC,
    identityMetadata?: HttpCacheIdentityMetadata,
    hints: string[] = [],
  ): Promise<void> {
    const distributed = await resolveDistributedCache();
    if (!distributed) return;

    const hashStr = typeof hash === "string" ? hash : unbrand(hash);
    const urlStr = typeof url === "string" ? url : unbrand(url);

    try {
      // CRITICAL: Always tokenize before storing
      const portableCode = tokenize(code);

      // Validate invariant
      assertPortable(portableCode);

      const portableStr = unbrand(portableCode);

      const writes = [
        { key: distributedKey("url", hashStr), value: portableStr, ttl },
        { key: distributedKey("code", hashStr), value: portableStr, ttl },
        { key: distributedKey("hash", hashStr), value: urlStr, ttl },
      ];
      if (hints.length && distributed.getBatch) {
        writes.push(graphEntry(hashStr, hints, ttl));
      }
      if (identityMetadata) {
        const importMapFingerprint = identityMetadata.importMapFingerprint ??
          await fingerprintImportMap(identityMetadata.importMap);
        writes.push(
          {
            key: distributedKey("import-map", importMapFingerprint),
            value: JSON.stringify(identityMetadata.importMap),
            ttl,
          },
          {
            key: distributedKey("identity", hashStr),
            value: JSON.stringify({
              url: identityMetadata.url,
              reactVersion: identityMetadata.reactVersion,
              serverExternalPackages: identityMetadata.serverExternalPackages,
              localReact: identityMetadata.localReact,
              importMapFingerprint,
            }),
            ttl,
          },
        );
      }
      enqueueDistributedWrites(distributed, writes);

      logger.debug("Queued code for distributed cache", { hash: hashStr });
    } catch (error) {
      if (error instanceof VeryfrontError && error.slug === "cache-invariant-violation") {
        throw error;
      }
      logger.debug("Set code failed", { hash: hashStr, error });
    }
  }

  /** Backfill a missing index without rewriting the cached module or its metadata. */
  async backfillGraph(hash: string, hints: string[]): Promise<void> {
    if (!hints.length) return;
    try {
      const distributed = await resolveDistributedCache();
      if (distributed?.getBatch) {
        enqueueDistributedWrites(distributed, [
          graphEntry(hash, hints, HTTP_MODULE_DISTRIBUTED_TTL_SEC),
        ]);
      }
    } catch (error) {
      logger.debug("Could not backfill bundle graph", { error });
    }
  }

  /**
   * Batch get multiple bundle codes from distributed cache.
   * ALWAYS returns LocalModuleCode (detokenized) for each successful fetch.
   *
   * @param hashes - Array of bundle hashes to fetch
   * @returns Map of hash -> local code (missing/failed hashes not included)
   */
  async getBatchCodes(
    hashes: Array<BundleHash | string>,
    hints?: Set<string>,
    prefetch: string[] = [],
  ): Promise<Map<string, LocalModuleCode>> {
    const distributed = await resolveDistributedCache();
    if (!distributed) return new Map();

    const results = new Map<string, LocalModuleCode>();
    const hashStrs = hashes.map((h) => (typeof h === "string" ? h : unbrand(h)));
    hashStrs.push(...prefetch);

    const codeKeys = hashStrs.map((h) => distributedKey("code", h));
    const keyToHash = new Map(hashStrs.map((h, i) => [codeKeys[i], h]));

    try {
      const keys = [...codeKeys];
      if (hints && distributed.getBatch && keys.length * 2 <= BATCH_FETCH_CHUNK_SIZE) {
        for (const hash of hashStrs) keys.push(distributedKey("graph", hash));
      }
      const required = keys.length > hashes.length
        ? new Set(codeKeys.slice(0, hashes.length))
        : undefined;
      const values = await readDistributedKeysDirect(
        distributed,
        keys,
        BATCH_FETCH_CHUNK_SIZE,
        required,
      );
      appendRecoveredBatchCodes(values, keyToHash, results);
      if (hints) collectHints(hints, results, values);
    } catch (error) {
      logger.debug("Batch get failed", { error });
    }

    return results;
  }

  /**
   * Get the original URL for a bundle hash.
   *
   * @param hash - Bundle hash
   * @returns Original URL or null
   */
  async getOriginalUrl(hash: BundleHash | string): Promise<string | null> {
    const distributed = await resolveDistributedCache();
    if (!distributed) return null;

    const hashStr = typeof hash === "string" ? hash : unbrand(hash);

    try {
      return await readDistributedKey(distributed, distributedKey("hash", hashStr));
    } catch (_) {
      /* expected: distributed cache may be unavailable */
      return null;
    }
  }

  /** Return the full rewrite identity needed to reproduce a bundle by URL. */
  async getIdentityMetadata(
    hash: BundleHash | string,
  ): Promise<HttpCacheIdentityMetadata | null> {
    const distributed = await resolveDistributedCache();
    if (!distributed) return null;

    const hashStr = typeof hash === "string" ? hash : unbrand(hash);
    try {
      const raw = await readDistributedKey(distributed, distributedKey("identity", hashStr));
      if (!raw) return null;
      const parsed = parseIdentityMetadata(raw);
      if (!parsed || "importMap" in parsed) return parsed;

      const rawImportMap = await readDistributedKey(
        distributed,
        distributedKey("import-map", parsed.importMapFingerprint),
      );
      const importMap = await parseVerifiedImportMap(rawImportMap, parsed.importMapFingerprint);
      if (!importMap) return null;

      return { ...parsed, importMap };
    } catch {
      return null;
    }
  }

  /**
   * Look up the rewrite identity and original URL of many bundles at once.
   *
   * Equivalent to calling {@link getIdentityMetadata} and, when it finds
   * nothing, {@link getOriginalUrl} for every hash, but it reads each key kind
   * in batches and fetches each shared import map once.
   */
  async getBatchRecoveryIdentities(
    hashes: ReadonlyArray<BundleHash | string>,
  ): Promise<Map<string, BundleRecoveryIdentity>> {
    const hashStrs = [...new Set(hashes.map((h) => (typeof h === "string" ? h : unbrand(h))))];
    const results = new Map<string, BundleRecoveryIdentity>(
      hashStrs.map((hash) => [hash, { metadata: null, originalUrl: null }]),
    );
    const distributed = await resolveDistributedCache();
    if (!distributed || hashStrs.length === 0) return results;

    const parsedIdentities = await readIdentityReferences(distributed, hashStrs);
    const importMaps = await readVerifiedImportMaps(distributed, parsedIdentities.values());

    const withoutMetadata: string[] = [];
    for (const [hash, parsed] of parsedIdentities) {
      const metadata = resolveIdentityReference(parsed, importMaps);
      if (metadata) results.set(hash, { metadata, originalUrl: metadata.url });
      else withoutMetadata.push(hash);
    }

    const rawUrls = await readBatch(
      distributed,
      withoutMetadata.map((hash) => distributedKey("hash", hash)),
    );
    for (const hash of withoutMetadata) {
      results.set(hash, {
        metadata: null,
        originalUrl: rawUrls.get(distributedKey("hash", hash)) ?? null,
      });
    }

    return results;
  }

  /**
   * Delete a bundle from distributed cache.
   * Removes all keys associated with the hash (code, url, hash mapping).
   *
   * @param hash - Bundle hash to delete
   * @returns true if deletion was attempted, false if cache unavailable
   */
  async deleteCode(hash: BundleHash | string): Promise<boolean> {
    const distributed = await resolveDistributedCache();
    if (!distributed) return false;

    const hashStr = typeof hash === "string" ? hash : unbrand(hash);

    try {
      const keys = ["url", "code", "hash", "identity", "graph"].map((prefix) =>
        distributedKey(prefix, hashStr)
      );
      // A write queued or sent before this delete must not bring the bundle back.
      await settleDistributedWritesBeforeDelete(distributed, keys);
      // Delete all keys associated with this hash
      await Promise.all(keys.map((key) => distributed.del(key)));

      logger.info("Deleted bundle from distributed cache", { hash: hashStr });
      return true;
    } catch (error) {
      logger.debug("Delete code failed", { hash: hashStr, error });
      return false;
    }
  }

  /**
   * Check if distributed cache is available.
   */
  async isAvailable(): Promise<boolean> {
    const distributed = await resolveDistributedCache();
    return distributed !== null;
  }
}

/**
 * Singleton instance of HttpBundleCache.
 * Use this for all distributed cache operations.
 */
export const httpBundleCache = new HttpBundleCache();

/**
 * Re-export transformation functions for use in migration.
 * These should eventually be removed once all code uses the wrapper.
 */
export { asBundleHash } from "./http-cache-invariants.ts";
export { flushDistributedWrites as flushHttpBundleCacheWrites } from "./http-cache-batcher.ts";
export { detokenize, tokenize };

/**
 * A single traversal may read ahead once, within the ordinary batch limit.
 * Only actual imports reach the caller's validation and materialization path.
 */
export class BundleGraphReader {
  private hints: Set<string> | undefined;
  private readonly codes = new Map<string, LocalModuleCode>();
  private readonly identities = new Map<string, BundleRecoveryIdentity>();

  constructor(private readonly cacheDir: string, hints?: string[]) {
    if (hints?.length) this.hints = new Set(hints.filter(isValidHttpBundleHash));
  }

  private async missingHints(missing: string[]): Promise<string[]> {
    const required = new Set(missing);
    const candidates = [...this.hints ?? []].filter((hash) => !required.has(hash))
      .slice(0, Math.max(0, BATCH_FETCH_CHUNK_SIZE - missing.length));
    const present = await Promise.all(candidates.map((hash) =>
      // A failed probe can defer this hint to normal dependency validation.
      exists(join(this.cacheDir, `http-${hash}.mjs`)).catch(() => true)
    ));
    return candidates.filter((_, index) => !present[index]);
  }

  private async load(missing: string[], recover: boolean): Promise<void> {
    const collect = !this.hints;
    const prefetch = this.hints?.size ? await this.missingHints(missing) : [];
    this.hints = new Set();
    const codes = await httpBundleCache.getBatchCodes(
      missing,
      collect ? this.hints : undefined,
      prefetch,
    );
    if (recover) {
      const identities = await httpBundleCache.getBatchRecoveryIdentities([...codes.keys()]);
      for (const [hash, identity] of identities) this.identities.set(hash, identity);
    }
    for (const [hash, code] of codes) this.codes.set(hash, code);
  }

  async read(hashes: string[], recover = false) {
    const missing = hashes.filter((hash) => !this.codes.has(hash));
    if (missing.length) await this.load(missing, recover);
    const codes = new Map<string, LocalModuleCode>();
    const identities = new Map<string, BundleRecoveryIdentity>();
    for (const hash of hashes) {
      const code = this.codes.get(hash);
      const identity = this.identities.get(hash);
      if (code) codes.set(hash, code);
      if (identity) identities.set(hash, identity);
      this.codes.delete(hash);
      this.identities.delete(hash);
    }
    return { codes, identities };
  }
}
