/**
 * Whether this build can prepare an isolated API route module.
 *
 * @module security/sandbox/isolation-capability
 */

import { isCompiledBinary } from "#veryfront/utils";
import {
  type FrameworkSpecifierResolver,
  resolveWorkerFrameworkModuleUrl,
} from "./worker-framework-linkage.ts";

let compiledOverrideForTests: boolean | undefined;
let frameworkResolverOverrideForTests: FrameworkSpecifierResolver | undefined;

/** Shared by every surface that reports the limitation, including the logs. */
export const ISOLATED_API_PREPARATION_UNSUPPORTED_REASON =
  "Isolated API route preparation is unavailable in this compiled runtime: framework " +
  "imports do not resolve to embedded framework modules inside the project worker's " +
  "read scope, so prepared route source cannot link from a worker data: URL";

/**
 * Whether isolated API route preparation can succeed in this runtime.
 *
 * A source run always can. A compiled binary can when its framework imports
 * resolve to embedded modules the project worker may read: worker-bound route
 * source links `veryfront` imports to those absolute URLs
 * (security/sandbox/worker-framework-linkage.ts), because the host realm's
 * relative `./_vf_*.mjs` sidecars cannot resolve from the worker's `data:` URL.
 *
 * @param compiled Override runtime detection, primarily for deterministic tests.
 * @param resolve Override framework specifier resolution, for tests.
 */
export function isIsolatedApiPreparationSupported(
  compiled: boolean = compiledOverrideForTests ?? isCompiledBinary(),
  resolve: FrameworkSpecifierResolver | undefined = frameworkResolverOverrideForTests,
): boolean {
  if (!compiled) return true;
  try {
    resolveWorkerFrameworkModuleUrl("veryfront", { resolve });
    return true;
  } catch {
    // expected: an unlinkable runtime reports unsupported and callers fail closed
    return false;
  }
}

/**
 * Force compiled-binary detection — testing only. Pass `undefined` to restore.
 *
 * `isCompiledBinary()` reads a module-load-time const and Deno has no module
 * mocking, so the compiled branch is otherwise unreachable in a unit test.
 * Callers that also read worker-pool isolation flags must follow this with
 * `__resetPoolForTests()`.
 */
export function __setCompiledBinaryForTests(value: boolean | undefined): void {
  compiledOverrideForTests = value;
}

/**
 * Replace framework specifier resolution — testing only. Pass `undefined` to
 * restore. Lets a test reach the compiled runtime that cannot link worker
 * source, which a source run otherwise never is.
 */
export function __setFrameworkResolverForTests(
  resolve: FrameworkSpecifierResolver | undefined,
): void {
  frameworkResolverOverrideForTests = resolve;
}
