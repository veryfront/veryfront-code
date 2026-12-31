import { projectUsesExperimentalDecorators } from "#veryfront/transforms/shared/decorator-options.ts";
import {
  serverClientBoundaryCacheScope,
  usesServerClientBoundaries,
} from "#veryfront/rendering/rsc/server-jsx/config.ts";
import type { LocalReactPeerSnapshot } from "#veryfront/platform/compat/react-paths.ts";
import { captureSSRReactRuntimeIdentity } from "#veryfront/transforms/esm/http-cache-helpers.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import type { ModuleFetcherContext } from "../types.ts";
import { captureBoundedTextReader } from "#veryfront/platform/adapters/bounded-text-reader.ts";
import { join } from "#veryfront/compat/path";
import { hashCodeHex } from "#veryfront/utils/hash-utils.ts";
import { MAX_MDX_MODULE_CODE_BYTES } from "./limits.ts";

async function localManifestScope(context: ModuleFetcherContext): Promise<string> {
  if (!context.isLocalProject || context.dependencyPinningCacheKey?.startsWith("on:")) return "";
  const path = join(context.projectDir, "package.json");
  if (!(await context.adapter.fs.exists(path))) return "\0manifest:missing";
  const manifest = await captureBoundedTextReader(context.adapter.fs).readUtf8(
    path,
    MAX_MDX_MODULE_CODE_BYTES,
    "Project package manifest",
  );
  // Unpinned built-in rewrites still depend on the project's declarations.
  // Fingerprint raw contents so validation stays with the transform that needs it.
  return `\0manifest:${hashCodeHex(manifest.content)}`;
}

/** Capture one effective version/scope pair for a top-level fetch graph. */
export function getModuleFetcherReactRuntimeIdentity(
  context: ModuleFetcherContext,
  capture: typeof captureSSRReactRuntimeIdentity = captureSSRReactRuntimeIdentity,
): { reactVersion: string; scope: Promise<string>; peers: LocalReactPeerSnapshot } {
  if (context.reactRuntimeIdentity) return context.reactRuntimeIdentity;
  const installed = capture();
  const reactVersion = context.reactVersion ?? installed.reactVersion ?? REACT_DEFAULT_VERSION;
  const identity = { reactVersion, scope: installed.scope, peers: installed.peers };
  context.reactVersion = reactVersion;
  context.reactRuntimeScope = identity.scope;
  context.reactRuntimeIdentity = identity;
  return identity;
}

const moduleRuntimeScopes = new WeakMap<ModuleFetcherContext, Promise<string | undefined>>();

/** All modules of a fetch graph share the project compiler variant, including importers. */
export function getModuleFetcherRuntimeScope(
  context: ModuleFetcherContext,
): Promise<string | undefined> {
  const existing = moduleRuntimeScopes.get(context);
  if (existing) return existing;
  const scope = Promise.all([
    getModuleFetcherReactRuntimeIdentity(context).scope,
    projectUsesExperimentalDecorators(context.projectDir, context.adapter),
    localManifestScope(context),
  ]).then(([reactScope, experimentalDecorators, manifestScope]) => {
    const scope = serverClientBoundaryCacheScope(
      reactScope,
      usesServerClientBoundaries(context.dependencyPinningSource),
    );
    const compilerScope = experimentalDecorators
      ? `${scope ?? ""}\0experimental-decorators`
      : scope;
    return manifestScope ? `${compilerScope ?? ""}${manifestScope}` : compilerScope;
  });
  moduleRuntimeScopes.set(context, scope);
  return scope;
}
