import type { DISCOVERY_GLOBAL_VERYFRONT_MODULES } from "./import-rewriter.ts";
import { INITIALIZATION_ERROR } from "#veryfront/errors";

export type DiscoveryRuntimeModuleName = (typeof DISCOVERY_GLOBAL_VERYFRONT_MODULES)[number];

export type DiscoveryRuntimeModules = Record<DiscoveryRuntimeModuleName, unknown>;

let runtimeModules: DiscoveryRuntimeModules | undefined;

/** Register modules embedded for compiled-binary discovery. */
export function registerDiscoveryRuntimeModules(modules: DiscoveryRuntimeModules): void {
  runtimeModules = modules;
}

/**
 * Load the modules embedded for compiled-binary discovery, then return them.
 *
 * The bootstrap imports every public entry point, so it loads only when
 * discovery first needs the registry rather than on every CLI start. The
 * specifier stays a string literal so `deno compile` still embeds it.
 */
export async function loadDiscoveryRuntimeModules(): Promise<DiscoveryRuntimeModules> {
  if (!runtimeModules) await import("./runtime-modules-bootstrap.ts");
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
