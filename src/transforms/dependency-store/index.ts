/**
 * The server's dependency store: esm.sh as the build source, a directory on
 * this server as its own copy, and an S3-compatible object store as the
 * storage every server shares.
 *
 * The object store is used when its settings are in the host environment (see
 * `OBJECT_STORE_ENV`). Without them the local directory is the whole store,
 * and only servers that mount one directory at
 * `VERYFRONT_DEPENDENCY_STORE_DIR` share it. The settings are read by the
 * host and are not part of any environment a project's code can read.
 *
 * @module transforms/dependency-store
 */
import { join } from "node:path";
import { computeHash, serverLogger } from "#veryfront/utils";
import { getCacheBaseDir } from "#veryfront/utils/cache-dir.ts";
import { MAX_BUNDLE_CHUNK_SIZE_BYTES } from "#veryfront/utils/constants/buffers.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import { createDiskDependencyBackend } from "./disk-backend.ts";
import { createEsmShDependencySource } from "./esm-sh-source.ts";
import { createObjectStoreBackend, readObjectStoreSettings } from "./object-store-backend.ts";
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
const STORE_DIR_ENV = "VERYFRONT_DEPENDENCY_STORE_DIR";

export function createDependencyStore(
  options: { directory: string; shared?: DependencyStoreBackend },
): DependencyStore {
  return new DependencyStore({
    local: createDiskDependencyBackend(options.directory),
    shared: options.shared,
    source: createEsmShDependencySource(),
    maxEntryBytes: MAX_BUNDLE_CHUNK_SIZE_BYTES,
    hash: computeHash,
    onWarning: (message) => logger.warn(message),
  });
}

let store: DependencyStore | undefined;

/**
 * The shared backend the host environment configures, or undefined when it
 * configures none. Throws when the settings are incomplete.
 */
export function sharedBackendFromEnv(
  env: (name: string) => string | undefined = getHostEnv,
): DependencyStoreBackend | undefined {
  const settings = readObjectStoreSettings(env);
  if (settings === null) return undefined;
  return createObjectStoreBackend({ ...settings, maxBytes: MAX_BUNDLE_CHUNK_SIZE_BYTES });
}

export function getDependencyStore(): DependencyStore {
  store ??= createDependencyStore({
    directory: getHostEnv(STORE_DIR_ENV) ?? join(getCacheBaseDir(), "veryfront-dependency-store"),
    shared: sharedBackendFromEnv(),
  });
  return store;
}

/** Replace the server's store, or drop it, for tests. */
export function __setDependencyStoreForTests(next?: DependencyStore): void {
  store = next;
}
