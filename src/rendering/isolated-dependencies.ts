/**
 * Which dependency snapshots a project worker can render with
 * (`WORKER_ISOLATION_SSR`).
 *
 * @module rendering/isolated-dependencies
 */

import { ReactPackageIdentityError } from "#veryfront/platform/compat/react-paths.ts";
import type { DependencyPinningSnapshot } from "#veryfront/transforms/esm/dependency-snapshot.ts";
import { resolveProjectReactVersion } from "#veryfront/transforms/esm/package-registry.ts";
import type { PreparedReactRenderer } from "#veryfront/security/sandbox/worker-types.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import {
  isPreparableReactVersion,
  loadReactRenderer,
  notPreparedYet,
  type ReactRendererOptions,
} from "./react-renderers.ts";
import { TimeoutError } from "./utils/stream-utils.ts";

/** The React version a snapshot selects. */
async function selectedReactVersion(
  snapshot: Partial<DependencyPinningSnapshot>,
): Promise<string> {
  const { cacheKey } = snapshot;
  if (cacheKey === undefined || cacheKey === "off") return REACT_DEFAULT_VERSION;
  // Only the snapshot decides: no adapter and no project directory, so no
  // installed or prepared React is consulted.
  return await resolveProjectReactVersion({
    dependencyPinningCacheKey: cacheKey,
    dependencyPinningDependencies: snapshot.dependencies,
    dependencyPinningConfiguredVersions: snapshot.configuredVersions,
  });
}

/**
 * Names why a snapshot cannot be rendered, or `undefined` when it can. A
 * version that no renderer can be prepared for is refused rather than rendered
 * with another one.
 */
export async function unsupportedDependencySnapshot(
  snapshot: Partial<DependencyPinningSnapshot>,
): Promise<string | undefined> {
  if (snapshot.cacheKey === "on:unknown") return "a package.json that cannot be read";
  let version: string;
  try {
    version = await selectedReactVersion(snapshot);
  } catch (error) {
    if (!(error instanceof ReactPackageIdentityError)) throw error;
    return "the React or React DOM package that package.json declares";
  }
  return version === REACT_DEFAULT_VERSION || isPreparableReactVersion(version)
    ? undefined
    : `React ${version} (it renders with stable versions of React 19)`;
}

/**
 * The renderer a project needs in place of the built-in one, or `undefined`
 * when it uses that one's version.
 */
export async function loadProjectReact(
  snapshot: Partial<DependencyPinningSnapshot>,
  within: <T>(work: Promise<T>) => Promise<T>,
  options?: ReactRendererOptions,
): Promise<PreparedReactRenderer | undefined> {
  const version = await selectedReactVersion(snapshot);
  if (version === REACT_DEFAULT_VERSION) return undefined;
  try {
    return await within(loadReactRenderer(version, options));
  } catch (error) {
    // The preparation goes on, and a later visit finds it.
    throw error instanceof TimeoutError ? notPreparedYet(version) : error;
  }
}
