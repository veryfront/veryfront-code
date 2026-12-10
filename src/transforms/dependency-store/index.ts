/**
 * The server's dependency store: esm.sh as the build source, the distributed
 * cache backend as shared storage, and a process-local store where no
 * distributed backend is configured.
 *
 * @module transforms/dependency-store
 */
import { createCacheBackend, createDistributedCacheAccessor } from "#veryfront/cache/backend.ts";
import { computeHash, serverLogger } from "#veryfront/utils";
import { MAX_BUNDLE_CHUNK_SIZE_BYTES } from "#veryfront/utils/constants/buffers.ts";
import { createEsmShDependencySource } from "./esm-sh-source.ts";
import { DependencyStore } from "./store.ts";

export {
  type DependencyEntry,
  DependencyIntegrityError,
  type DependencyRequest,
  DependencyStore,
  type DependencyStoreBackend,
  DependencyUnavailableError,
  describeDependency,
} from "./store.ts";

const logger = serverLogger.component("dependency-store");

/**
 * The longest lifetime the distributed cache accepts. A module in use is
 * rewritten before it lapses (see `DependencyStore`), so only a dependency
 * nothing has imported for a day is built again.
 */
const ENTRY_TTL_SECONDS = 86_400;

const getBackend = createDistributedCacheAccessor(
  () => createCacheBackend({ keyPrefix: "dependency-store" }),
  "DEPENDENCY-STORE",
);

function createDefaultStore(): DependencyStore {
  return new DependencyStore({
    backend: getBackend,
    source: createEsmShDependencySource(),
    maxEntryBytes: MAX_BUNDLE_CHUNK_SIZE_BYTES,
    entryTtlSeconds: ENTRY_TTL_SECONDS,
    resolutionTtlSeconds: ENTRY_TTL_SECONDS,
    hash: computeHash,
    onWarning: (message) => logger.warn(message),
  });
}

let store: DependencyStore | undefined;

export function getDependencyStore(): DependencyStore {
  store ??= createDefaultStore();
  return store;
}

/** Drop the process-local store, or install one, for tests. */
export function __setDependencyStoreForTests(next?: DependencyStore): void {
  store = next;
}
