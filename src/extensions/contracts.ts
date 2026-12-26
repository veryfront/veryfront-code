/**
 * Contract registry — runtime resolution of extension-provided implementations.
 *
 * @beta
 * @module extensions/contracts
 */

import { MISSING_EXTENSION_ERROR } from "./errors.ts";
import { currentInstallTarget, formatInstallCommandFor } from "./install-target.ts";
import { getRecommendation } from "./recommendations.ts";
import { assertCanonicalNonEmptyString } from "./runtime-validation.ts";
import {
  registerUnmanagedContract,
  resetContractRegistry,
  tryResolveRegisteredContract,
  unregisterContract,
} from "./contract-registry-internal.ts";

/** Resolve path segments to an absolute path. */
export function resolve<T>(name: string): T {
  assertCanonicalNonEmptyString(name, "Contract name");
  const impl = tryResolveRegisteredContract<T>(name);
  if (impl === undefined) {
    const recommendation = getRecommendation(name);
    // The command follows the project's client: `deno add` in an npm project
    // is a command the reader cannot use.
    const detail = recommendation
      ? `Install it with: ${formatInstallCommandFor(recommendation, currentInstallTarget())}`
      : undefined;
    throw MISSING_EXTENSION_ERROR.create({
      message: detail
        ? `Missing extension for contract "${name}". ${detail}`
        : `Missing extension for contract "${name}"`,
      detail,
    });
  }
  return impl;
}

/** Try to resolve. */
export function tryResolve<T>(name: string): T | undefined {
  assertCanonicalNonEmptyString(name, "Contract name");
  return tryResolveRegisteredContract<T>(name);
}

/** Register. */
export function register<T>(name: string, impl: T): void {
  assertCanonicalNonEmptyString(name, "Contract name");
  if (impl === undefined) {
    throw new TypeError(`Contract "${name}" implementation must not be undefined`);
  }
  registerUnmanagedContract(name, impl);
}

/** Unregister. */
export function unregister(name: string): void {
  assertCanonicalNonEmptyString(name, "Contract name");
  unregisterContract(name);
}

/** Reset. */
export function reset(): void {
  resetContractRegistry();
}
