/**
 * The server's dependency store: esm.sh as the build source, a directory on
 * this server as its own copy, and an S3-compatible object store as the
 * storage every server shares.
 *
 * The object store is used when its settings are in the host environment (see
 * `OBJECT_STORE_ENV`). Without them the local directory is the whole store,
 * and only servers that mount one directory at
 * `VERYFRONT_DEPENDENCY_STORE_DIR` share it. The settings are read from the
 * operator's environment only: a project's env files do not configure it.
 *
 * A server uses the object store only when it runs project code in workers on
 * every surface. A server that runs any of it in its own process starts as one
 * that was given no object store, and says so in its log.
 *
 * @module transforms/dependency-store
 */
import { join } from "node:path";
import { computeHash, serverLogger } from "#veryfront/utils";
import { getOperatorCacheBaseDir } from "#veryfront/utils/cache-dir.ts";
import { isProduction } from "#veryfront/platform/environment.ts";
import { MAX_BUNDLE_CHUNK_SIZE_BYTES } from "#veryfront/utils/constants/buffers.ts";
import { getHostEnvExcludingEnvFile } from "#veryfront/platform/compat/process.ts";
import {
  getIsolationPosture,
  type IsolationPosture,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { createDiskDependencyBackend, STORE_MAX_BYTES_ENV } from "./disk-backend.ts";
import { OBJECT_STORE_CONFIGURATION_ERROR as STORE_CONFIGURATION_ERROR } from "./object-store-backend.ts";
import { createEsmShDependencySource } from "./esm-sh-source.ts";
import {
  createObjectStoreBackend,
  type ObjectStoreSettings,
  readObjectStoreSettings,
} from "./object-store-backend.ts";
import { DependencyStore, type DependencyStoreBackend } from "./store.ts";

export { createDiskDependencyBackend } from "./disk-backend.ts";
export {
  createObjectStoreBackend,
  OBJECT_STORE_CONFIGURATION_ERROR,
  OBJECT_STORE_ENV,
  type ObjectStoreSettings,
  readObjectStoreSettings,
} from "./object-store-backend.ts";
export {
  DEPENDENCY_INTEGRITY_ERROR,
  DEPENDENCY_UNAVAILABLE_ERROR,
  type DependencyEntry,
  type DependencyRequest,
  DependencyStore,
  type DependencyStoreBackend,
  describeDependency,
  isDependencyIntegrityError,
  isDependencyUnavailableError,
} from "./store.ts";

const logger = serverLogger.component("dependency-store");
/** Set by the operator. A project's env files do not configure the store. */
const STORE_DIR_ENV = "VERYFRONT_DEPENDENCY_STORE_DIR";

export function createDependencyStore(
  options: {
    directory: string;
    shared?: DependencyStoreBackend;
    exactVersionsOnly?: boolean;
    /** The directory's size limit. */
    maxBytes?: number;
  },
): DependencyStore {
  return new DependencyStore({
    local: createDiskDependencyBackend(options.directory, { maxBytes: options.maxBytes }),
    shared: options.shared,
    // A module's parts can be larger than the one module they bundle into.
    source: createEsmShDependencySource({ maxBuildBytes: 2 * MAX_BUNDLE_CHUNK_SIZE_BYTES }),
    maxEntryBytes: MAX_BUNDLE_CHUNK_SIZE_BYTES,
    hash: computeHash,
    exactVersionsOnly: options.exactVersionsOnly,
    onWarning: (message) => logger.warn(message),
  });
}

/**
 * Where the store lives and what it may resolve. A production server that was
 * given no store directory keeps the store under its own cache directory,
 * which no other server reads, so it links exact versions only.
 */
export function dependencyStorePlacement(
  options: { configuredDirectory: string | undefined; cacheBaseDir: string; production: boolean },
): { directory: string; exactVersionsOnly: boolean } {
  const configured = options.configuredDirectory?.trim();
  if (configured) return { directory: configured, exactVersionsOnly: false };
  return {
    directory: join(options.cacheBaseDir, "veryfront-dependency-store"),
    exactVersionsOnly: options.production,
  };
}

const DEFAULT_STORE_MAX_BYTES = 10 * 1024 * 1024 * 1024;

/** The directory's size limit: the operator's, or 10 GiB. */
export function storeMaxBytes(configured: string | undefined): number {
  const value = configured?.trim();
  if (!value) return DEFAULT_STORE_MAX_BYTES;
  const bytes = Number(value);
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    throw STORE_CONFIGURATION_ERROR.create({
      message: `${STORE_MAX_BYTES_ENV} must be a whole number of bytes above zero`,
    });
  }
  return bytes;
}

let store: DependencyStore | undefined;

/**
 * The object store the operator's environment configures, or null when it
 * configures none. Throws when the settings are incomplete.
 */
export function objectStoreFromEnv(
  env: (name: string) => string | undefined = getHostEnvExcludingEnvFile,
): { backend: DependencyStoreBackend; settings: ObjectStoreSettings } | null {
  const settings = readObjectStoreSettings(env);
  if (settings === null) return null;
  return {
    settings,
    backend: createObjectStoreBackend({ ...settings, maxBytes: MAX_BUNDLE_CHUNK_SIZE_BYTES }),
  };
}

/**
 * Where this server keeps its copy. A copy of an object store has its own
 * directory per endpoint and bucket: records a server wrote while it had no
 * shared storage, or for another bucket, were never checked against this one
 * and must not be read as copies of it.
 */
export function localCopyDirectory(base: string, shared: ObjectStoreSettings | null): string {
  if (shared === null) return base;
  // The whole origin: one host can serve different object stores on two ports.
  const origin = new URL(shared.endpoint).host.replaceAll(":", "_");
  return join(base, "copies", origin, shared.bucket);
}

/**
 * Whether this server runs project code in its own process: any surface that
 * does not run in workers, or a grant to run project code on the host.
 */
export function runsProjectCodeInOwnProcess(
  posture: Pick<IsolationPosture, "api" | "data" | "ssr" | "hostExecutionGranted">,
): boolean {
  const workersOnly = posture.api.effective && posture.data.effective && posture.ssr.effective;
  return !workersOnly || posture.hostExecutionGranted;
}

/**
 * What the server's store is made of. A server that runs project code in its
 * own process sets a configured object store aside and is placed as a server
 * without one.
 */
export function dependencyStoreParts(
  options: {
    placement: { directory: string; exactVersionsOnly: boolean };
    shared: { backend: DependencyStoreBackend; settings: ObjectStoreSettings } | null;
    projectCodeInProcess: boolean;
  },
): {
  directory: string;
  shared: DependencyStoreBackend | undefined;
  exactVersionsOnly: boolean;
  sharedSetAside: boolean;
} {
  const sharedSetAside = options.shared !== null && options.projectCodeInProcess;
  const shared = sharedSetAside ? null : options.shared;
  return {
    directory: localCopyDirectory(options.placement.directory, shared?.settings ?? null),
    shared: shared?.backend,
    // An object store records one answer for every server.
    exactVersionsOnly: shared === null && options.placement.exactVersionsOnly,
    sharedSetAside,
  };
}

export function getDependencyStore(): DependencyStore {
  if (store) return store;
  const placement = dependencyStorePlacement({
    configuredDirectory: getHostEnvExcludingEnvFile(STORE_DIR_ENV),
    cacheBaseDir: getOperatorCacheBaseDir(),
    production: isProduction(),
  });
  const parts = dependencyStoreParts({
    placement,
    shared: objectStoreFromEnv(),
    projectCodeInProcess: runsProjectCodeInOwnProcess(getIsolationPosture()),
  });
  if (parts.sharedSetAside) {
    logger.error(
      "The shared dependency store is configured but not used: this server runs project code " +
        "in its own process. It keeps dependencies in its local directory" +
        (parts.exactVersionsOnly ? " and links exact versions only" : "") +
        ". Run API routes, page data and page rendering in workers to use the shared store",
      { requiredFlags: ["WORKER_ISOLATION_API", "WORKER_ISOLATION_DATA", "WORKER_ISOLATION_SSR"] },
    );
  }
  store = createDependencyStore({
    directory: parts.directory,
    shared: parts.shared,
    exactVersionsOnly: parts.exactVersionsOnly,
    maxBytes: storeMaxBytes(getHostEnvExcludingEnvFile(STORE_MAX_BYTES_ENV)),
  });
  return store;
}

/** Replace the server's store, or drop it, for tests. */
export function __setDependencyStoreForTests(next?: DependencyStore): void {
  store = next;
}
