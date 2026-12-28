/**
 * What kind of item a module that failed to load was loaded for. Kept apart
 * from the public discovery result, whose errors name only the file.
 *
 * @module discovery/failed-module
 */

import type { DiscoveryResult } from "./types.ts";

type DiscoveryError = DiscoveryResult["errors"][number];

const failedModuleTypes = new WeakMap<DiscoveryError, string>();

/** The discovery error of a module that could not be loaded for a `typeName`. */
export function createFailedModuleError(
  file: string,
  error: Error,
  typeName: string,
): DiscoveryError {
  const failed = { file, error };
  failedModuleTypes.set(failed, typeName);
  return failed;
}

/** The kind of item the module was loaded for, or undefined for any other error. */
export function getFailedModuleType(error: DiscoveryError): string | undefined {
  return failedModuleTypes.get(error);
}
