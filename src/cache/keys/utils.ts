/********************************************************************************
 * Cache Key Utilities
 *
 * Parsing, filtering, and normalization functions for cache keys.
 *
 * @module core/cache/keys/utils
 ********************************************************************************/

import { createHash } from "node:crypto";
import { VERSION } from "#veryfront/utils/version.ts";
import { computeHash } from "#veryfront/utils";
import { type Span, SpanNames } from "#veryfront/observability";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";

import { cacheRegistry } from "../registry.ts";

import { isRenderCompileModeSegment } from "./render-compile-mode.ts";

import { DEFAULT_EXCLUDED_QUERY_PARAMS, type QueryParamCacheOptions } from "./prefixes.ts";

const cacheKeyPartEncoder = new TextEncoder();
const pathHashEncoder = new TextEncoder();

// 64-bit FNV-1a parameters (run twice with independent seeds to yield a 128-bit
// digest). Replaces the previous 32-bit DJB2 hash, whose ~16-bit birthday bound
// meant cache-key collisions became likely at only ~77k unique paths — a
// cross-tenant risk since two colliding project paths would share a cache prefix.
const FNV64_MASK = (1n << 64n) - 1n;
const FNV64_PRIME = 1099511628211n;
const FNV64_OFFSET_A = 14695981039346656037n;
const FNV64_OFFSET_B = 1099511628211n;

/**
 * Strong, deterministic, synchronous path hash. Produces a 128-bit lowercase-hex
 * digest by running two independently-seeded 64-bit FNV-1a passes over the UTF-8
 * bytes of the input. Sync (BigInt, no crypto.subtle) because the cache-key
 * builders that call it are synchronous hot paths.
 */
function strongPathHash(input: string): string {
  const bytes = pathHashEncoder.encode(input);
  let a = FNV64_OFFSET_A;
  let b = FNV64_OFFSET_B;
  for (const rawByte of bytes) {
    const byte = BigInt(rawByte);
    a = ((a ^ byte) * FNV64_PRIME) & FNV64_MASK;
    b = ((b ^ (byte + 0x9en)) * FNV64_PRIME) & FNV64_MASK;
  }
  return a.toString(16).padStart(16, "0") + b.toString(16).padStart(16, "0");
}

export function parseRenderCacheKey(cacheKey: string): {
  projectId: string;
  environment: string;
  releaseKey: string;
  version: string;
  /** Compile mode segment, absent on keys written before it existed. */
  compileMode?: string;
  contentKey: string;
} | null {
  const parts = cacheKey.split(":");
  if (parts.length < 5) return null;

  const [projectId, environment, releaseKey, version, ...contentParts] = parts;
  if (!projectId || !environment || !releaseKey || !version) return null;

  // The compile mode sits between the version and the content key. Keys that
  // predate it keep parsing, with the mode reported as absent rather than
  // guessed.
  const compileMode = isRenderCompileModeSegment(contentParts[0])
    ? contentParts.shift()
    : undefined;

  return {
    projectId,
    environment,
    releaseKey,
    version,
    compileMode,
    contentKey: contentParts.join(":"),
  };
}

/**
 * Create a portable key from a path string.
 * Combines a hash (for uniqueness) with the folder name (for readability).
 * Example: "/Users/alice/projects/my-app" -> "local-7a3b2f1c-my-app"
 *
 * This ensures cache keys are:
 * - Portable across different machines and environments
 * - Debuggable (folder name visible at a glance)
 * - Unique (hash prevents collisions for same folder name in different locations)
 */
export function hashPathWithName(path: string): string {
  if (!path) return "local-default";

  // Extract folder name for readability
  const folderName = path.split("/").filter(Boolean).pop() || "unknown";

  return `local-${strongPathHash(path)}-${folderName}`;
}

/**
 * Normalize a file path for use in cache keys.
 * Converts absolute paths to portable format: hash + filename for uniqueness and debuggability.
 *
 * Examples:
 * - "/Users/alice/project/components/Button.tsx" -> "a3f2b1c4-Button.tsx"
 * - "components/Button.tsx" -> "components/Button.tsx" (already relative)
 */
export function normalizeFilePath(filePath: string): string {
  // Already relative path - keep as-is
  if (!filePath.startsWith("/")) {
    return filePath;
  }

  // Extract filename for readability
  const parts = filePath.split("/");
  const fileName = parts.pop() || "unknown";

  return `${strongPathHash(filePath)}-${fileName}`;
}

/**
 * Filter query params based on the specified policy.
 *
 * @param params - URLSearchParams to filter
 * @param options - Query param handling options
 * @returns Filtered entries array
 */
export function filterQueryParams(
  params: URLSearchParams,
  options?: QueryParamCacheOptions,
): Array<[string, string]> {
  const policy = options?.policy ?? "exclude-list";
  const paramList = options?.params ?? [];

  const entries = [...params.entries()];

  switch (policy) {
    case "ignore-all":
      return [];

    case "include-list":
      return entries.filter(([key]) => paramList.includes(key));

    case "exclude-list": {
      const excludeSet = new Set(
        [...DEFAULT_EXCLUDED_QUERY_PARAMS, ...paramList].map(normalizeQueryParamName),
      );
      return entries.filter(([key]) => !excludeSet.has(normalizeQueryParamName(key)));
    }

    case "include-all":
    default:
      return entries;
  }
}

function normalizeQueryParamName(param: string): string {
  return param.toLowerCase();
}

/**
 * Encode query params for use in internal cache-key construction.
 *
 * This encoding uses `_HH` byte escapes to avoid collisions between queries.
 *
 * @param url - URL or URLSearchParams to extract query params from
 * @param options - Query param handling options
 * @returns Encoded query string for cache-key construction, or an empty string
 */
export function sanitizeQueryParamsForCacheKey(
  url: URL | URLSearchParams,
  options?: QueryParamCacheOptions,
): string {
  const params = url instanceof URL ? url.searchParams : url;

  // Filter params based on policy
  const filtered = filterQueryParams(params, options);
  if (filtered.length === 0) return "";

  const sorted = sortQueryParamsForCacheKey(filtered);

  // Build sanitized string using allowed characters:
  // - Use hyphen (-) instead of equals (=)
  // - Use two underscores (__) instead of ampersand (&), which no escape contains
  // - Encode special characters as _HH, and the hyphen in names
  const sanitized = sorted
    .map(([key, value]) => {
      const safeKey = encodeCacheKeyPart(key, /[^a-zA-Z0-9.]/gu);
      const safeValue = encodeCacheKeyPart(value, /[^a-zA-Z0-9.-]/gu);
      return `${safeKey}-${safeValue}`;
    })
    .join("__");

  return boundCacheKeyPart(sanitized);
}

function sortQueryParamsForCacheKey(entries: Array<[string, string]>): Array<[string, string]> {
  const grouped = new Map<string, Array<[string, string]>>();

  for (const entry of entries) {
    const [key] = entry;
    const group = grouped.get(key);
    if (group) {
      group.push(entry);
    } else {
      grouped.set(key, [entry]);
    }
  }

  return [...grouped.keys()]
    .sort((leftKey, rightKey) => leftKey.localeCompare(rightKey))
    .flatMap((key) => grouped.get(key)!);
}

/** Longest page name or query that a key holds as it is. */
const CACHE_KEY_PART_MAX_LENGTH = 128;

/**
 * Replace a long encoded part with its hash. A key over the length limit of a cache store
 * could not be cleared by its start. No encoded part starts with `_x`.
 */
export function boundCacheKeyPart(part: string): string {
  if (part.length <= CACHE_KEY_PART_MAX_LENGTH) return part;
  return `_x${createHash("sha256").update(part).digest("hex")}`;
}

/**
 * Encode every character that `unsafe` matches as `_HH` bytes. `unsafe` must match the
 * underscore. The result holds only characters that every cache store keeps as they are,
 * so an entry can be cleared by the start of its key.
 */
export function encodeCacheKeyPart(value: string, unsafe: RegExp): string {
  return value.replace(
    unsafe,
    (char) =>
      Array.from(
        cacheKeyPartEncoder.encode(char),
        (byte) => `_${byte.toString(16).toUpperCase().padStart(2, "0")}`,
      ).join(""),
  );
}

// Keep these constraints aligned with veryfront-api's shared cache schemas.
const CACHE_KEY_MAX_LENGTH = 512;
const SANITIZED_CACHE_KEY_MARKER = "vf-sanitized:";
const SHA256_HEX_LENGTH = 64;
const MAX_TRUSTED_PREFIX_LENGTH = CACHE_KEY_MAX_LENGTH -
  1 -
  SANITIZED_CACHE_KEY_MARKER.length -
  SHA256_HEX_LENGTH;
export const CACHE_KEY_ALLOWED_PATTERN = /^[a-zA-Z0-9_:./-]+$/;
export const CACHE_PATTERN_ALLOWED_PATTERN = /^[a-zA-Z0-9_:.*/-]+$/;

/**
 * True when a concrete cache key is valid for the API cache backend (non-empty
 * and within the key character set, with no `*`).
 */
export function isValidCacheKey(key: string): boolean {
  return key.length > 0 &&
    key.length <= CACHE_KEY_MAX_LENGTH &&
    CACHE_KEY_ALLOWED_PATTERN.test(key);
}

/**
 * True when a del-pattern is valid for the API cache backend (non-empty and
 * within the key character set plus the `*` glob wildcard).
 */
export function isValidCachePattern(pattern: string): boolean {
  return pattern.length > 0 &&
    pattern.length <= CACHE_KEY_MAX_LENGTH &&
    CACHE_PATTERN_ALLOWED_PATTERN.test(pattern);
}

/**
 * Guarantee a concrete cache key only contains characters the API cache backend
 * accepts, so a malformed key can never reach the backend and trigger an
 * `HTTP 400: Cache key contains invalid characters` (which, on the control-plane
 * `/execute` path, loops until the request is flagged stuck; see veryfront
 * issues #162 / #175).
 *
 * Ordinary valid keys are returned unchanged. Complete dot segments, malformed,
 * empty, overlong, and reserved-namespace keys become a deterministic SHA-256 fallback. No part of
 * the unsafe key is retained because it may contain a credential or other
 * sensitive path data. A separately supplied trusted backend prefix can be
 * retained so prefix-based invalidation still reaches the fallback entry.
 * Reserving the namespace prevents a valid raw key from being mistaken for a
 * generated fallback key.
 *
 * Intended for concrete keys only. Delete patterns are validated and rejected
 * separately because rewriting a glob could broaden its deletion scope.
 */
export async function sanitizeCacheKey(key: string, trustedPrefix = ""): Promise<string> {
  // URL parsing normalizes complete dot segments even when percent-encoded.
  if (
    key !== "." && key !== ".." && isValidCacheKey(key) &&
    !key.includes(SANITIZED_CACHE_KEY_MARKER)
  ) return key;

  const safePrefix = CACHE_KEY_ALLOWED_PATTERN.test(trustedPrefix) &&
      !trustedPrefix.includes(SANITIZED_CACHE_KEY_MARKER)
    ? `${trustedPrefix.slice(0, MAX_TRUSTED_PREFIX_LENGTH)}:`
    : "";
  return `${safePrefix}${SANITIZED_CACHE_KEY_MARKER}${await computeHash(key)}`;
}

export function createCacheKeyFilter(options: {
  projectId?: string;
  environment?: "production" | "preview";
  version?: string;
  prefix?: string;
}): (key: string) => boolean {
  return (key: string): boolean => {
    const parts = key.split(":");
    if (parts.length < 2) return false;

    if (options.prefix && !key.startsWith(options.prefix)) return false;

    if (options.projectId) {
      const projectId = options.projectId;
      const hasProjectId = parts[1] === projectId ||
        (parts.length > 2 && parts[2] === projectId) ||
        parts.includes(projectId);

      if (!hasProjectId) return false;
    }

    if (options.environment && !parts.includes(options.environment)) return false;
    if (options.version && !parts.includes(options.version)) return false;

    return true;
  };
}

export function getCacheKeyVersion(): string {
  return VERSION;
}

export function getAllKeysForProject(projectId: string): Map<string, string[]> {
  return cacheRegistry.getKeysForProject(projectId);
}

export function getAllKeysForProjectAsync(
  projectId: string,
  includeRedis: boolean = true,
): Promise<{ memory: Map<string, string[]>; redis: Map<string, string[]> }> {
  return withSpan(
    SpanNames.CACHE_KEYS_GET_ALL_ASYNC,
    async (span?: Span) => {
      const result = await cacheRegistry.getAllKeysForProjectAsync(projectId, includeRedis);
      span?.setAttribute("cache.include_redis", includeRedis);
      return result;
    },
    { "cache.project_id": projectId },
  );
}

export function deleteAllKeysForProject(projectId: string): number {
  return cacheRegistry.deleteKeysForProject(projectId);
}

export function deleteAllKeysForProjectAsync(
  projectId: string,
): Promise<{ memoryDeleted: number; redisDeleted: number }> {
  return withSpan(
    SpanNames.CACHE_KEYS_DELETE_ALL_ASYNC,
    async (span?: Span) => {
      const result = await cacheRegistry.deleteAllKeysForProjectAsync(projectId);
      span?.setAttribute("cache.memory.deleted", result.memoryDeleted);
      span?.setAttribute("cache.redis.deleted", result.redisDeleted);
      return result;
    },
    { "cache.project_id": projectId },
  );
}
