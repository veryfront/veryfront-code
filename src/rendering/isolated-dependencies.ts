/**
 * Which dependency snapshots a project worker can render with
 * (`WORKER_ISOLATION_SSR`).
 *
 * @module rendering/isolated-dependencies
 */

import { ReactPackageIdentityError } from "#veryfront/platform/compat/react-paths.ts";
import type { DependencyPinningSnapshot } from "#veryfront/transforms/esm/dependency-snapshot.ts";
import { resolveProjectReactVersion } from "#veryfront/transforms/esm/package-registry.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";

/**
 * Names why a snapshot cannot be rendered, or `undefined` when it can. The
 * worker's renderer has one React, so a snapshot that selects another version
 * is refused rather than rendered with the wrong one.
 */
export async function unsupportedDependencySnapshot(
  snapshot: Partial<DependencyPinningSnapshot>,
): Promise<string | undefined> {
  const { cacheKey } = snapshot;
  if (cacheKey === undefined || cacheKey === "off") return undefined;
  if (cacheKey === "on:unknown") return "a package.json that cannot be read";
  let version: string;
  try {
    // Only the snapshot decides: no adapter and no project directory, so no
    // installed or prepared React is consulted.
    version = await resolveProjectReactVersion({
      dependencyPinningCacheKey: cacheKey,
      dependencyPinningDependencies: snapshot.dependencies,
      dependencyPinningConfiguredVersions: snapshot.configuredVersions,
    });
  } catch (error) {
    if (!(error instanceof ReactPackageIdentityError)) throw error;
    return "the React or React DOM package that package.json declares";
  }
  return version === REACT_DEFAULT_VERSION
    ? undefined
    : `React ${version} (it renders with React ${REACT_DEFAULT_VERSION})`;
}
