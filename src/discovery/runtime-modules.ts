import type { DISCOVERY_GLOBAL_VERYFRONT_MODULES } from "./import-rewriter.ts";
import { INITIALIZATION_ERROR } from "#veryfront/errors";

export type DiscoveryRuntimeModuleName = (typeof DISCOVERY_GLOBAL_VERYFRONT_MODULES)[number];

export type DiscoveryRuntimeModules = Record<DiscoveryRuntimeModuleName, unknown>;

let runtimeModules: DiscoveryRuntimeModules | undefined;

/** Register modules embedded for compiled-binary discovery. */
export function registerDiscoveryRuntimeModules(modules: DiscoveryRuntimeModules): void {
  runtimeModules = modules;
}

let runtimeModulesLoader: (() => Promise<unknown>) | undefined;

/**
 * Register how to load the compiled-binary discovery registry on first use.
 *
 * The bootstrap imports every public entry point, so the CLI entry point
 * registers a loader instead of importing it on every start. The loader lives
 * in the entry point, not here, so other compiled binaries that reach
 * discovery (the proxy) do not embed the bootstrap's module graph.
 */
export function registerDiscoveryRuntimeModulesLoader(load: () => Promise<unknown>): void {
  runtimeModulesLoader = load;
}

/** Load the compiled-binary discovery registry if needed, then return it. */
export async function loadDiscoveryRuntimeModules(): Promise<DiscoveryRuntimeModules> {
  if (!runtimeModules && runtimeModulesLoader) await runtimeModulesLoader();
  return getDiscoveryRuntimeModules();
}

/** Return modules embedded for compiled-binary discovery. */
export function getDiscoveryRuntimeModules(): DiscoveryRuntimeModules {
  if (!runtimeModules) {
    throw INITIALIZATION_ERROR.create({
      detail: "Compiled discovery runtime modules were not initialized",
    });
  }
  return runtimeModules;
}
