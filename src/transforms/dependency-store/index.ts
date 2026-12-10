/**
 * The server's dependency store: esm.sh as the build source and a directory
 * on this server as storage.
 *
 * No storage every server shares is configured here. A shared backend has to
 * be durable and offer an atomic create-if-absent write (see
 * `DependencyStoreBackend`); the distributed cache backends expire what they
 * hold and overwrite on write, so none of them qualifies. Servers that mount
 * one directory at `VERYFRONT_DEPENDENCY_STORE_DIR` do share a store.
 *
 * @module transforms/dependency-store
 */
import { join } from "node:path";
import { computeHash, serverLogger } from "#veryfront/utils";
import { getCacheBaseDir } from "#veryfront/utils/cache-dir.ts";
import { MAX_BUNDLE_CHUNK_SIZE_BYTES } from "#veryfront/utils/constants/buffers.ts";
import { getHostEnvExcludingEnvFile } from "#veryfront/platform/compat/process.ts";
import { createDiskDependencyBackend } from "./disk-backend.ts";
import { createEsmShDependencySource } from "./esm-sh-source.ts";
import { DependencyStore, type DependencyStoreBackend } from "./store.ts";

export { createDiskDependencyBackend } from "./disk-backend.ts";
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

export function getDependencyStore(): DependencyStore {
  store ??= createDependencyStore({
    directory: getHostEnvExcludingEnvFile(STORE_DIR_ENV) ??
      join(getCacheBaseDir(), "veryfront-dependency-store"),
  });
  return store;
}

/** Replace the server's store, or drop it, for tests. */
export function __setDependencyStoreForTests(next?: DependencyStore): void {
  store = next;
}
