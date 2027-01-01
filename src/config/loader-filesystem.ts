import { CONFIG_VALIDATION_FAILED } from "#veryfront/errors/error-registry.ts";
import { getHostEnv } from "#veryfront/platform/compat/process/env.ts";
import type { Logger } from "#veryfront/utils/logger/logger.ts";
import type { VeryfrontConfig } from "./schemas/index.ts";

/** Cache TTL for veryfront-api filesystem in proxy mode */
const DEFAULT_FS_CACHE_TTL_MS = 60_000;
/** Maximum retry attempts for veryfront-api filesystem requests */
const DEFAULT_FS_MAX_RETRIES = 3;
/** Initial backoff delay between retries */
const DEFAULT_FS_INITIAL_DELAY_MS = 500;
/** Maximum backoff delay between retries */
const DEFAULT_FS_MAX_DELAY_MS = 5_000;

function requireProxyApiBaseUrl(value: string | undefined): string {
  const normalized = value?.trim();
  if (!normalized) {
    throw CONFIG_VALIDATION_FAILED.create({
      detail: "PROXY_MODE=1 requires VERYFRONT_API_BASE_URL",
    });
  }

  try {
    const url = new URL(normalized);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      !url.hostname ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new TypeError("unsupported proxy API URL");
    }
    return `${url.origin}${url.pathname.replace(/(?<!\/)\/+$/, "")}`;
  } catch {
    throw CONFIG_VALIDATION_FAILED.create({
      detail:
        "VERYFRONT_API_BASE_URL must be an HTTP(S) base URL without credentials, query, or fragment in proxy mode",
    });
  }
}

/**
 * Creates default fs config based on environment.
 * In proxy mode (PROXY_MODE=1), uses veryfront-api filesystem.
 * Otherwise uses local filesystem.
 */
export function getDefaultFsConfig(logger: Logger): VeryfrontConfig["fs"] {
  const proxyModeEnv = getHostEnv("PROXY_MODE");
  const isProxyMode = proxyModeEnv === "1";
  const apiBaseUrl = getHostEnv("VERYFRONT_API_BASE_URL");

  logger.debug("getDefaultFsConfig called", {
    proxyModeEnv,
    isProxyMode,
    hasApiBaseUrl: Boolean(apiBaseUrl),
  });

  if (isProxyMode) {
    const trustedApiBaseUrl = requireProxyApiBaseUrl(apiBaseUrl);
    logger.info("Using veryfront-api filesystem (proxy mode)");
    return {
      type: "veryfront-api",
      veryfront: {
        apiBaseUrl: trustedApiBaseUrl,
        proxyMode: true,
        cache: { enabled: true, ttl: DEFAULT_FS_CACHE_TTL_MS },
        retry: {
          maxRetries: DEFAULT_FS_MAX_RETRIES,
          initialDelay: DEFAULT_FS_INITIAL_DELAY_MS,
          maxDelay: DEFAULT_FS_MAX_DELAY_MS,
        },
      },
    };
  }

  logger.debug("Using local filesystem (no proxy mode)");
  return { type: "local" };
}

const FILESYSTEM_BACKEND_KEYS = ["local", "veryfront", "memory", "github"] as const;
type FilesystemBackendKey = (typeof FILESYSTEM_BACKEND_KEYS)[number];

function filesystemBackendKey(
  type: string,
): FilesystemBackendKey {
  switch (type) {
    case "local":
    case "memory":
    case "github":
      return type;
    case "veryfront-api":
      return "veryfront";
    default:
      throw CONFIG_VALIDATION_FAILED.create({
        detail: `Unsupported filesystem backend "${type}"`,
      });
  }
}

function assertFilesystemBackendOptionsMatch(
  selectedKey: FilesystemBackendKey,
  selectedType: string,
  userConfig: VeryfrontConfig["fs"],
): void {
  for (const key of FILESYSTEM_BACKEND_KEYS) {
    if (key !== selectedKey && userConfig?.[key] !== undefined) {
      throw CONFIG_VALIDATION_FAILED.create({
        detail: `Filesystem options for "${key}" do not match selected backend "${selectedType}"`,
      });
    }
  }
}

function mergeVeryfrontFilesystemOptions(
  selectedDefaults: VeryfrontConfig["fs"],
  userConfig: VeryfrontConfig["fs"],
): NonNullable<NonNullable<VeryfrontConfig["fs"]>["veryfront"]> {
  const veryfront = {
    ...selectedDefaults?.veryfront,
    ...userConfig?.veryfront,
  } as NonNullable<NonNullable<VeryfrontConfig["fs"]>["veryfront"]>;
  if (selectedDefaults?.veryfront?.cache || userConfig?.veryfront?.cache) {
    veryfront.cache = {
      ...selectedDefaults?.veryfront?.cache,
      ...userConfig?.veryfront?.cache,
    };
  }
  if (selectedDefaults?.veryfront?.retry || userConfig?.veryfront?.retry) {
    veryfront.retry = {
      ...selectedDefaults?.veryfront?.retry,
      ...userConfig?.veryfront?.retry,
    };
  }
  return veryfront;
}

function mergeGithubFilesystemOptions(
  selectedDefaults: VeryfrontConfig["fs"],
  userConfig: VeryfrontConfig["fs"],
): NonNullable<NonNullable<VeryfrontConfig["fs"]>["github"]> {
  const github = {
    ...selectedDefaults?.github,
    ...userConfig?.github,
  } as NonNullable<NonNullable<VeryfrontConfig["fs"]>["github"]>;
  if (selectedDefaults?.github?.cache || userConfig?.github?.cache) {
    github.cache = {
      ...selectedDefaults?.github?.cache,
      ...userConfig?.github?.cache,
    };
  }
  if (selectedDefaults?.github?.retry || userConfig?.github?.retry) {
    github.retry = {
      ...selectedDefaults?.github?.retry,
      ...userConfig?.github?.retry,
    };
  }
  return github;
}

function assertPlatformManagedFilesystemNotOverridden(userConfig: VeryfrontConfig["fs"]): void {
  if (userConfig && Object.keys(userConfig).length > 0) {
    throw CONFIG_VALIDATION_FAILED.create({
      detail:
        "Filesystem configuration is platform-managed in proxy mode and cannot be overridden by project config",
    });
  }
}

export function mergeFilesystemConfig(
  defaults: VeryfrontConfig["fs"],
  userConfig: VeryfrontConfig["fs"],
): NonNullable<VeryfrontConfig["fs"]> {
  if (defaults?.type === "veryfront-api" && defaults.veryfront?.proxyMode === true) {
    assertPlatformManagedFilesystemNotOverridden(userConfig);
    return {
      ...defaults,
      veryfront: {
        ...defaults.veryfront,
        ...(defaults.veryfront.cache ? { cache: { ...defaults.veryfront.cache } } : {}),
        ...(defaults.veryfront.retry ? { retry: { ...defaults.veryfront.retry } } : {}),
      },
    };
  }

  const selectedType = userConfig?.type ?? defaults?.type ?? "local";
  const selectedKey = filesystemBackendKey(selectedType);
  assertFilesystemBackendOptionsMatch(selectedKey, selectedType, userConfig);

  const selectedDefaults = defaults?.type === selectedType ? defaults : undefined;
  const merged: NonNullable<VeryfrontConfig["fs"]> = {
    type: selectedType,
  };

  if (selectedKey === "local" && (selectedDefaults?.local || userConfig?.local)) {
    merged.local = { ...selectedDefaults?.local, ...userConfig?.local };
  } else if (selectedKey === "memory" && (selectedDefaults?.memory || userConfig?.memory)) {
    merged.memory = { ...selectedDefaults?.memory, ...userConfig?.memory };
  } else if (
    selectedKey === "veryfront" &&
    (selectedDefaults?.veryfront || userConfig?.veryfront)
  ) {
    merged.veryfront = mergeVeryfrontFilesystemOptions(selectedDefaults, userConfig);
  } else if (selectedKey === "github" && (selectedDefaults?.github || userConfig?.github)) {
    merged.github = mergeGithubFilesystemOptions(selectedDefaults, userConfig);
  }

  return merged;
}
